import { doctorCaseDetailSchema, doctorQueueSchema, encounterCompletionPreviewSchema } from '@clinmesh/contracts/his'
import { expect, test } from './fixtures.ts'

test('医生原位查看七项完诊清单、定位缺项并明确确认后才提交', async ({ page, browserApp }) => {
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: 'CM-OP-20261030-001', allergies: [], caseId: 'card-case',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'card-encounter', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: { id: 'card-patient', identifier: 'SYNTHETIC-CARD', name: '卡片测试患者', gender: 'male', synthetic: true, versionId: '1' },
    presentation: { chiefComplaint: '咽痛两天', summary: '咽痛两天', vitalSigns: {
      temperatureC: 37, pulseBpm: 80, respirationBpm: 18,
      bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98,
    } },
    priorFacts: [], status: 'first-visit', taskId: 'card-task', taskVersion: '1',
  })
  const next = { ...detail, caseId: 'next-case', patient: { ...detail.patient, id: 'next-patient', name: '下一位患者' },
    encounter: { ...detail.encounter, id: 'next-encounter' } }
  await page.route('**/api/his/v1/doctor/cases/next-case', route => route.fulfill({ json: next }))
  let ready = false
  let blocked = false
  let completed = false
  let submissions = 0
  let caseReads = 0
  const preview = () => encounterCompletionPreviewSchema.parse({
    canComplete: ready && !blocked, encounterId: detail.encounter.id, encounterVersion: '1', items: [
      { code: 'primary-diagnosis-confirmed', target: 'diagnosis', status: ready ? 'complete' : 'incomplete', statusText: ready ? '主诊断已确认' : '待确认主诊断' },
      { code: 'clinical-document-signed', target: 'clinical-document', status: ready ? 'complete' : 'incomplete', statusText: ready ? '门诊病历已签署' : '待签署门诊病历' },
      { code: 'required-reports-acknowledged', target: 'laboratory', status: 'complete', statusText: '必需报告已阅' },
      { code: 'medication-conclusion-recorded', target: 'medication-conclusion', status: 'complete', statusText: '用药结论已记录' },
      { code: 'no-pending-drafts', target: 'clinical-document', status: 'complete', statusText: '无待提交草稿' },
      { code: 'disposition-complete', target: 'clinical-document', status: 'complete', statusText: '已填写处置方案' },
      { code: 'follow-up-complete', target: 'clinical-document', status: 'complete', statusText: '已填写随访安排' },
    ],
  })
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({ json: doctorQueueSchema.parse({
    items: [completed ? next : detail].map(item => ({ ...item, encounterId: item.encounter.id, encounterVersion: '1' })),
    page: 1, pageSize: 20, total: 1, hasNextPage: false,
  }) }))
  await page.route('**/api/his/v1/doctor/cases/card-case', route => {
    caseReads += 1
    return completed ? route.fulfill({ status: 503,
    json: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'exception', diagnostics: 'Synthetic case refresh failure' }] },
  }) : route.fulfill({ json: detail })
  })
  await page.route('**/api/his/v1/encounters/card-encounter/completion', route => route.fulfill({ json: preview() }))
  await page.route('**/api/his/v1/encounters/card-encounter/actions/complete', route => {
    submissions += 1
    expect(route.request().postDataJSON()).toEqual({ expectedVersions: { 'Encounter/card-encounter': '1' }, input: {} })
    completed = true
    return route.fulfill({ json: { data: { completedAt: '2026-10-30T08:00:00Z', encounterId: detail.encounter.id, encounterVersion: '2', status: 'completed' },
      auditId: 'audit-card', effects: [], requestId: 'request-card', warnings: [] } })
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const patient = page.getByRole('region', { name: '当前患者', exact: true })
  const completionBar = page.getByRole('region', { name: '当前操作', exact: true })
  await expect(completionBar.getByRole('button', { name: '完诊核对 5/7', exact: true })).toBeVisible()
  const flow = page.getByRole('list', { name: '办理流程', exact: true })
  await expect(flow.locator('[aria-current="step"]')).toHaveText('接诊')
  await expect(patient.getByRole('button', { name: /完诊清单/ })).toHaveCount(0)
  await completionBar.getByRole('button', { name: '完诊核对 5/7', exact: true }).click()
  const checklist = page.getByRole('region', { name: '完诊清单', exact: true })
  for (const label of ['主诊断', '门诊病历', '用药结论', '外院资料', '报告']) {
    await expect(checklist.getByText(label, { exact: true })).toBeVisible()
  }
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  const actions = page.getByRole('region', { name: '完诊操作', exact: true })
  await expect(checklist.getByRole('listitem')).toHaveCount(5)
  await expect(actions).toContainText('主诊断')
  await expect(actions).toContainText('门诊病历')
  await actions.getByRole('button', { name: '前往诊断', exact: true }).click()
  await expect(page.getByRole('tab', { name: '诊断', exact: true })).toHaveAttribute('aria-selected', 'true')
  expect(submissions).toBe(0)

  ready = true
  blocked = true
  await page.reload()
  await completionBar.getByRole('button', { name: '完诊核对 7/7', exact: true }).click()
  await expect(actions).toContainText('暂不能完诊')
  await expect(actions.getByRole('button', { name: '签署并完诊', exact: true })).toHaveCount(0)
  await actions.getByRole('button', { name: '返回核对', exact: true }).click()
  await expect(completionBar.getByRole('button', { name: '完诊核对 7/7', exact: true })).toBeFocused()
  expect(submissions).toBe(0)
  blocked = false
  await page.reload()
  await completionBar.getByRole('button', { name: '完诊核对 7/7', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  const confirm = actions.getByRole('button', { name: '签署并完诊', exact: true })
  await expect(confirm).toHaveAttribute('data-agent-confirm', '签署并完诊')
  await expect(actions).not.toContainText('本次门诊结束')
  await expect(confirm).toBeEnabled()
  await actions.getByRole('button', { name: '返回', exact: true }).click()
  expect(submissions).toBe(0)
  await completionBar.getByRole('button', { name: '完诊核对 7/7', exact: true }).click()
  await confirm.click()
  await expect.poll(() => submissions).toBe(1)
  await expect(patient.getByText('已完诊 · 病例只读', { exact: true })).toBeVisible()
  await expect(flow.getByText('接诊 · 已完成', { exact: true })).toBeVisible()
  await expect(flow.locator('[aria-current="step"]')).toHaveCount(0)
  await expect(flow.getByText('缴费', { exact: true })).toBeVisible()
  await expect(flow.getByText('发药', { exact: true })).toBeVisible()
  await expect(actions).toContainText('已完诊')
  await expect(actions).toContainText('完诊列表')
  await expect(actions.getByRole('status')).toHaveText('已完诊 · 已交给收费处缴费')
  await expect(patient.getByText(/体温 .+℃ · 脉搏 /)).toBeVisible()
  const refreshError = page.getByRole('alert').filter({ hasText: '病例刷新失败' })
  await expect(refreshError).toBeVisible()
  const readsBeforeRetry = caseReads
  await refreshError.getByRole('button', { name: '重试', exact: true }).click()
  await expect.poll(() => caseReads).toBeGreaterThan(readsBeforeRetry)
  expect(submissions).toBe(1)
  await page.getByRole('button', { name: '选择病例 下一位患者' }).click()
  await expect(patient).toContainText('下一位患者')
  await expect(page.locator('body')).not.toContainText('已完诊 · 卡片测试患者')
  await expect(page.locator('body')).not.toContainText('已交给收费处缴费')
  if (process.env.CLINMESH_T06_SHOTS_DIR) await page.screenshot({ path: process.env.CLINMESH_T06_SHOTS_DIR + '/switch.png' })
})

test('开始首诊的迟到回执不抢回已切换的待诊患者', async ({ page, browserApp }) => {
  let subscriptions = 0
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/his/v1/workspace/events') subscriptions++
  })
  const details = ['甲', '乙'].map((name, index) => doctorCaseDetailSchema.parse({
    registrationNumber: null, allergies: [], caseId: `late-start-${index}`,
    encounter: { id: `late-start-encounter-${index}`, status: 'in-progress', versionId: '1' },
    patient: { id: `late-start-patient-${index}`, identifier: `SYNTHETIC-LATE-${index}`, name: `合成待诊患者${name}`, synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'awaiting-doctor', taskId: `late-start-task-${index}`, taskVersion: '1',
  }))
  let releaseCommand!: () => void
  const command = new Promise<void>(resolve => { releaseCommand = resolve })
  let submissions = 0
  await page.route('**/api/his/v1/doctor/queue?*', route => {
    const view = new URL(route.request().url()).searchParams.get('view')
    const items = details.filter(detail => view === null || (view === 'waiting') === (detail.status === 'awaiting-doctor'))
      .map(detail => ({ ...detail, encounterId: detail.encounter.id, encounterVersion: detail.encounter.versionId }))
    return route.fulfill({ json: doctorQueueSchema.parse({ items, page: 1, pageSize: 20, total: items.length, hasNextPage: false }) })
  })
  await page.route('**/api/his/v1/doctor/cases/late-start-*', route => route.fulfill({
    json: details.find(detail => new URL(route.request().url()).pathname.endsWith(`/${detail.caseId}`)),
  }))
  await page.route('**/api/his/v1/encounters/late-start-encounter-0/actions/start-first-visit', async route => {
    submissions += 1
    expect(route.request().postDataJSON()).toEqual({
      expectedVersions: { 'Encounter/late-start-encounter-0': '1', 'Task/late-start-task-0': '1' }, input: {},
    })
    await command
    details[0]!.status = 'first-visit'
    details[0]!.encounter.versionId = '2'
    details[0]!.taskVersion = '2'
    await route.fulfill({ json: { data: { encounterVersion: '2', status: 'first-visit', taskVersion: '2' },
      auditId: 'audit-late-start', effects: [], requestId: 'request-late-start', warnings: [] } })
  })
  try {
    await page.goto(`${browserApp.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(browserApp.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    const patient = page.getByRole('region', { name: '当前患者', exact: true })
    await expect(patient.getByRole('heading', { name: '合成待诊患者甲', exact: true })).toBeVisible()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect.poll(() => submissions).toBe(1)
    const beforeSwitch = subscriptions
    expect(beforeSwitch).toBeGreaterThan(0)
    await page.getByRole('button', { name: '选择病例 合成待诊患者乙', exact: true }).click()
    await expect(patient.getByRole('heading', { name: '合成待诊患者乙', exact: true })).toBeVisible()
    expect(subscriptions).toBe(beforeSwitch)
    const refreshed = Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/his/v1/doctor/cases/late-start-0'),
      ...[null, 'waiting'].map(view => page.waitForResponse(async response => {
        const url = new URL(response.url())
        if (url.pathname !== '/api/his/v1/doctor/queue' || url.searchParams.get('view') !== view || !response.ok()) return false
        const data = doctorQueueSchema.parse(await response.json())
        return view === null ? data.items.some(item => item.caseId === 'late-start-0' && item.status === 'first-visit')
          : data.items.every(item => item.caseId !== 'late-start-0')
      })),
    ])
    releaseCommand()
    await Promise.all((await refreshed).map(response => response.finished()))
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toBeEnabled()
    await expect(patient.getByRole('heading', { name: '合成待诊患者乙', exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: '待诊', exact: true })).toHaveAttribute('aria-selected', 'true')
    expect(submissions).toBe(1)
  } finally { releaseCommand() }
})

for (const revisit of [false, true]) {
  for (const source of ['failed', 'other-page'] as const) {
    test(`${revisit ? '复诊' : '首诊'}成功后在${source === 'failed' ? '队列读取失败' : '病例不在全量当前页'}时仍进入在诊`, async ({ page, browserApp }) => {
      const waitingStatus = revisit ? 'awaiting-revisit' : 'awaiting-doctor'
      const nextStatus = revisit ? 'revisit-draft' : 'first-visit'
      const detail = doctorCaseDetailSchema.parse({
        registrationNumber: null, allergies: [], caseId: 'start-recovery',
        encounter: { id: 'start-recovery-encounter', status: 'in-progress', versionId: '1' },
        patient: { id: 'start-recovery-patient', identifier: 'SYNTHETIC-START-RECOVERY', name: '合成接诊恢复患者', synthetic: true, versionId: '1' },
        presentation: null, priorFacts: [], status: waitingStatus, taskId: 'start-recovery-task', taskVersion: '1',
      })
      let started = false
      let fallbackReads = 0
      let submissions = 0
      await page.route('**/api/his/v1/doctor/queue?*', route => {
        const view = new URL(route.request().url()).searchParams.get('view')
        if (started && view === null) {
          fallbackReads += 1
          if (source === 'failed') return route.fulfill({ status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE', message: 'Synthetic queue read failure' } } })
        }
        const item = { ...detail, encounterId: detail.encounter.id, encounterVersion: detail.encounter.versionId }
        const items = started && source === 'other-page' && view !== 'active'
          ? Array.from({ length: 20 }, (_, index) => ({ ...item, caseId: `earlier-case-${index}`,
            encounterId: `earlier-encounter-${index}`, encounterVersion: '1', status: waitingStatus,
            taskId: `earlier-task-${index}`, taskVersion: '1',
            patient: { ...detail.patient, id: `earlier-patient-${index}`, name: `合成排队患者${index}`, identifier: `SYNTHETIC-EARLIER-${index}` },
          }))
          : view === null || (view === 'waiting') === (detail.status === waitingStatus) ? [item] : []
        const total = started && source === 'other-page' && view === null ? 21 : items.length
        return route.fulfill({ json: doctorQueueSchema.parse({ items, page: 1, pageSize: 20, total, hasNextPage: total > 20 }) })
      })
      await page.route('**/api/his/v1/doctor/cases/start-recovery', route => route.fulfill({ json: detail }))
      await page.route(`**/api/his/v1/encounters/start-recovery-encounter/actions/${revisit ? 'start-revisit' : 'start-first-visit'}`, route => {
        submissions += 1
        expect(route.request().postDataJSON()).toEqual({
          expectedVersions: { 'Encounter/start-recovery-encounter': '1', 'Task/start-recovery-task': '1' }, input: {},
        })
        started = true
        detail.status = nextStatus
        detail.encounter.versionId = '2'
        detail.taskVersion = '2'
        return route.fulfill({ json: { data: { encounterVersion: '2', status: nextStatus, taskVersion: '2' },
          auditId: 'audit-start-recovery', effects: [], requestId: 'request-start-recovery', warnings: [] } })
      })
      await page.goto(`${browserApp.origin}/consultation`)
      await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
      await page.getByLabel('账户密码').fill(browserApp.password)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.getByRole('tab', { name: '待诊', exact: true }).click()
      await page.getByRole('button', { name: revisit ? '开始复诊' : '开始首诊', exact: true }).click()
      await expect(page.getByRole('tab', { name: '在诊', exact: true })).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByRole('region', { name: '当前患者', exact: true }).getByRole('heading', { name: detail.patient.name, exact: true })).toBeVisible()
      await expect(page.getByRole('list', { name: '办理流程', exact: true }).locator('[aria-current="step"]')).toHaveText('接诊')
      expect(fallbackReads).toBeGreaterThan(0)
      expect(submissions).toBe(1)
    })
  }
}

for (const revisit of [false, true]) {
  test(`${revisit ? '复诊' : '首诊'}迟到回执保留数据刷新但不离开完诊库`, async ({ page, browserApp }) => {
    const nextStatus = revisit ? 'revisit-draft' : 'first-visit'
    const detail = doctorCaseDetailSchema.parse({
      registrationNumber: null, allergies: [], caseId: 'unmount-start',
      encounter: { id: 'unmount-start-encounter', status: 'in-progress', versionId: '1' },
      patient: { id: 'unmount-start-patient', identifier: 'SYNTHETIC-UNMOUNT-START', name: '合成卸载隔离患者', synthetic: true, versionId: '1' },
      presentation: null, priorFacts: [], status: revisit ? 'awaiting-revisit' : 'awaiting-doctor', taskId: 'unmount-start-task', taskVersion: '1',
    })
    const earlierCases = Array.from({ length: 20 }, (_, index) => doctorCaseDetailSchema.parse({ ...detail,
      caseId: `unmount-earlier-${index}`, status: 'first-visit', taskId: `unmount-earlier-task-${index}`,
      encounter: { ...detail.encounter, id: `unmount-earlier-encounter-${index}` },
      patient: { ...detail.patient, id: `unmount-earlier-patient-${index}`, identifier: `SYNTHETIC-UNMOUNT-EARLIER-${index}`, name: `合成在诊患者${index}` },
    }))
    let releaseCommand!: () => void
    const command = new Promise<void>(resolve => { releaseCommand = resolve })
    let submissions = 0
    let started = false
    await page.route('**/api/his/v1/doctor/queue?*', route => {
      const view = new URL(route.request().url()).searchParams.get('view')
      const cases = view === 'waiting' ? started ? [] : [detail] : earlierCases
      const items = cases.map(item => ({ ...item, encounterId: item.encounter.id, encounterVersion: item.encounter.versionId }))
      const total = view === 'waiting' ? items.length : earlierCases.length + (view === null || started ? 1 : 0)
      return route.fulfill({ json: doctorQueueSchema.parse({ items, page: 1, pageSize: 20, total, hasNextPage: total > 20 }) })
    })
    await page.route('**/api/his/v1/doctor/cases/unmount-*', route => route.fulfill({
      json: [detail, ...earlierCases].find(item => new URL(route.request().url()).pathname.endsWith(`/${item.caseId}`)),
    }))
    await page.route('**/api/his/v1/doctor/completed-cases?*', route => route.fulfill({
      json: { items: [], page: 1, pageSize: 20, total: 0 },
    }))
    await page.route(`**/api/his/v1/encounters/unmount-start-encounter/actions/${revisit ? 'start-revisit' : 'start-first-visit'}`, async route => {
      submissions += 1
      expect(route.request().postDataJSON()).toEqual({
        expectedVersions: { 'Encounter/unmount-start-encounter': '1', 'Task/unmount-start-task': '1' }, input: {},
      })
      await command
      started = true
      detail.status = nextStatus
      detail.encounter.versionId = '2'
      detail.taskVersion = '2'
      await route.fulfill({ json: { data: { encounterVersion: '2', status: nextStatus, taskVersion: '2' },
        auditId: 'audit-unmount-start', effects: [], requestId: 'request-unmount-start', warnings: [] } })
    })
    try {
      await page.goto(`${browserApp.origin}/consultation`)
      await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
      await page.getByLabel('账户密码').fill(browserApp.password)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.getByRole('tab', { name: '待诊', exact: true }).click()
      await page.getByRole('button', { name: revisit ? '开始复诊' : '开始首诊', exact: true }).click()
      await expect.poll(() => submissions).toBe(1)
      await page.getByRole('tab', { name: '完诊', exact: true }).click()
      const completed = page.getByRole('tab', { name: '完诊', exact: true })
      await expect(completed).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByRole('heading', { name: '已完诊病例详情', exact: true })).toBeVisible()
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      const refresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/his/v1/doctor/cases/unmount-start')
      releaseCommand()
      const response = await refresh
      await response.finished()
      expect(doctorCaseDetailSchema.parse(await response.json())).toMatchObject({ status: nextStatus,
        encounter: { versionId: '2' }, taskVersion: '2' })
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      await expect(completed).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByRole('heading', { name: '已完诊病例详情', exact: true })).toBeVisible()
      expect(submissions).toBe(1)
    } finally { releaseCommand() }
  })
}

test('简化左侧患者队列卡片：第一行右侧日期时间、第二行性别年龄与社保/首诊、第三行主诉悬浮显示全文且无门诊号复制', async ({ page, browserApp }) => {
  const longComplaint = '间断胸骨后压榨样闷痛 6 小时，伴大汗、轻微气促及向左肩背部放射，静息后仅部分缓解。'
  const insuredDetail = doctorCaseDetailSchema.parse({
    registrationNumber: 'CM-OP-20260824-0103',
    allergies: [],
    caseId: 'simplified-card-insured',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'simplified-enc-1', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: {
      id: 'simplified-pat-1',
      identifier: 'SYN-SIMPLE-1',
      name: '陈志远',
      gender: 'male',
      birthDate: '1959-09-15',
      synthetic: true,
      versionId: '1',
    },
    presentation: {
      chiefComplaint: longComplaint,
      summary: longComplaint,
      vitalSigns: {
        temperatureC: 36.7,
        pulseBpm: 96,
        respirationBpm: 19,
        bloodPressure: { systolicMmHg: 148, diastolicMmHg: 90 },
        oxygenSaturationPct: 97,
      },
    },
    priorFacts: [],
    status: 'first-visit',
    taskId: 'simplified-task-1',
    taskVersion: '1',
    triage: {
      acuityCode: 'level-2',
      bloodPressure: { systolicMmHg: 148, diastolicMmHg: 90 },
      chiefComplaint: longComplaint,
      oxygenSaturationPct: 97,
      pulseBpm: 96,
      respirationBpm: 19,
      temperatureC: 36.7,
    },
  })
  const selfPayDetail = doctorCaseDetailSchema.parse({
    ...insuredDetail,
    caseId: 'simplified-card-selfpay',
    encounter: { id: 'simplified-enc-2', status: 'in-progress', versionId: '1' },
    patient: {
      id: 'simplified-pat-2',
      identifier: 'SYN-SIMPLE-2',
      name: '周明远',
      gender: 'male',
      birthDate: '1988-05-10',
      synthetic: true,
      versionId: '1',
    },
    registrationNumber: 'CM-OP-20260824-0112',
    taskId: 'simplified-task-2',
  })

  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({
    json: doctorQueueSchema.parse({
      items: [
        {
          ...insuredDetail,
          arrivedAt: '2026-08-24T09:05:00+08:00',
          encounterId: insuredDetail.encounter.id,
          encounterVersion: '1',
          payerType: 'social-insurance',
        },
        {
          ...selfPayDetail,
          arrivedAt: '2026-08-24T10:20:00+08:00',
          encounterId: selfPayDetail.encounter.id,
          encounterVersion: '1',
          payerType: 'self-pay',
        },
      ],
      page: 1,
      pageSize: 20,
      total: 2,
      hasNextPage: false,
    }),
  }))
  await page.route('**/api/his/v1/doctor/cases/simplified-card-*', route => route.fulfill({
    json: route.request().url().endsWith('simplified-card-selfpay') ? selfPayDetail : insuredDetail,
  }))
  await page.route('**/api/his/v1/encounters/simplified-enc-*/completion', route => route.fulfill({
    json: encounterCompletionPreviewSchema.parse({
      canComplete: false,
      encounterId: route.request().url().includes('simplified-enc-2') ? 'simplified-enc-2' : 'simplified-enc-1',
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
  }))

  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()

  const queue = page.getByRole('complementary', { name: '候诊队列', exact: true })
  await expect(queue).toBeVisible()

  const chenCard = queue.getByRole('button', { name: '选择病例 陈志远', exact: true })
  const zhouCard = queue.getByRole('button', { name: '选择病例 周明远', exact: true })
  await expect(chenCard).toBeVisible()
  await expect(zhouCard).toBeVisible()

  // 去掉门诊号与复制按钮（顶部患者横幅仍保留门诊号与复制按钮）
  await expect(queue).not.toContainText('CM-OP-20260824-0103')
  await expect(queue.getByRole('button', { name: /复制门诊号/ })).toHaveCount(0)
  const banner = page.getByRole('region', { name: '当前患者', exact: true })
  await expect(banner).toContainText('CM-OP-20260824-0103')
  await expect(banner.getByRole('button', { name: '复制门诊号 CM-OP-20260824-0103', exact: true })).toBeVisible()

  // 验证三行排版：第 1 行姓名 + 日期时间；第 2 行性别年龄 + 社保/自费 + 首诊（无「中」字、无急诊分级）
  const chenRowTexts = await chenCard.evaluate(el => Array.from(el.children).map(child => child.textContent ?? ''))
  expect(chenRowTexts).toHaveLength(3)
  expect(chenRowTexts[0]).toContain('陈志远')
  expect(chenRowTexts[0]).toContain('08-24 09:05')
  expect(chenRowTexts[0]).not.toContain('社保')
  expect(chenRowTexts[0]).not.toContain('男')
  expect(chenRowTexts[1]).toContain('男')
  expect(chenRowTexts[1]).toContain('岁')
  expect(chenRowTexts[1]).toContain('社保')
  expect(chenRowTexts[1]).toContain('首诊')
  expect(chenRowTexts[1]).not.toContain('首诊中')
  expect(chenRowTexts[1]).not.toContain('二级')
  await expect(banner).toContainText('二级 · 危重')
  await expect(zhouCard).toContainText('自费')
  await expect(zhouCard).toContainText('08-24 10:20')

  // 左侧队列列收窄至紧凑宽度（12rem / 192px），卡片高度紧凑且无横向溢出
  const queueBox = await page.locator('.clinmesh-card-queue').boundingBox()
  expect(queueBox).not.toBeNull()
  expect(queueBox!.width).toBeLessThanOrEqual(196)
  const cardBox = await queue.locator('[data-queue-patient-row]').first().boundingBox()
  expect(cardBox).not.toBeNull()
  expect(cardBox!.height).toBeLessThanOrEqual(70)
  const overflow = await queue.evaluate(el => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)

  // 主诉悬浮显示完整全文，点击主诉仍正常选人
  const zhouSummary = zhouCard.locator('[data-chief-complaint-summary]')
  await zhouSummary.hover()
  await expect(page.getByRole('tooltip')).toContainText(longComplaint)
  await zhouSummary.click()
  await expect(banner.getByRole('heading', { name: '周明远', exact: true })).toBeVisible()
})

test('门诊悬浮问诊：默认 C1 底部胶囊收起态、展开 C2 自由拖动缩放吸附、轻透精简与并行病历编辑', async ({ page, browserApp }) => {
  const consultationTurns = [
    { id: 'turn-1', kind: 'text' as const, messageText: '胸闷大概什么时候开始的？', personaRevision: null, recordedAt: '2026-08-24T09:05:00+08:00', reportReference: null, sequence: 1, source: 'doctor-typed' as const, speaker: 'doctor' as const },
    { id: 'turn-2', kind: 'text' as const, messageText: '大概三天前开始，活动后更明显。', personaRevision: 1, recordedAt: '2026-08-24T09:05:20+08:00', reportReference: null, sequence: 2, source: 'patient-agent' as const, speaker: 'patient' as const },
    { id: 'turn-3', kind: 'text' as const, messageText: '休息之后能缓解吗？', personaRevision: null, recordedAt: '2026-08-24T09:06:00+08:00', reportReference: null, sequence: 3, source: 'doctor-typed' as const, speaker: 'doctor' as const },
    { id: 'turn-4', kind: 'text' as const, messageText: '走快了会闷，停下来休息两分钟能缓解。', personaRevision: 1, recordedAt: '2026-08-24T09:06:25+08:00', reportReference: null, sequence: 4, source: 'patient-agent' as const, speaker: 'patient' as const },
  ]
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: 'CM-OP-20260824-0205',
    allergies: [],
    caseId: 'floating-consult-case',
    clinicalDocument: {
      draft: {
        allergyHistory: '',
        assessment: '',
        auxiliaryExamination: '',
        chiefComplaint: '活动后胸闷三天',
        disposition: '',
        familyHistory: '',
        followUp: '',
        historyOfPresentIllness: '患者近3天活动后胸闷。',
        menstrualHistory: '',
        obstetricHistory: '',
        physicalExamination: '',
        priorMedicalHistory: '',
        updatedAt: '2026-08-24T09:06:30+08:00',
        version: 1,
      },
      signed: [],
    },
    consultation: { turns: consultationTurns, version: 4 },
    encounter: { id: 'floating-consult-enc', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: {
      id: 'floating-consult-pat',
      identifier: 'SYN-FLOAT-1',
      name: '林素芬',
      gender: 'female',
      birthDate: '1965-04-12',
      synthetic: true,
      versionId: '1',
    },
    presentation: {
      chiefComplaint: '活动后胸闷三天',
      summary: '活动后胸闷三天',
      vitalSigns: {
        temperatureC: 36.6,
        pulseBpm: 82,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 136, diastolicMmHg: 84 },
        oxygenSaturationPct: 98,
      },
    },
    priorFacts: [],
    status: 'first-visit',
    taskId: 'floating-consult-task',
    taskVersion: '1',
  })

  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({
    json: doctorQueueSchema.parse({
      items: [{
        ...detail,
        arrivedAt: '2026-08-24T09:00:00+08:00',
        encounterId: detail.encounter.id,
        encounterVersion: '1',
        payerType: 'social-insurance',
      }],
      page: 1,
      pageSize: 20,
      total: 1,
      hasNextPage: false,
    }),
  }))
  await page.route('**/api/his/v1/doctor/cases/floating-consult-case', route => route.fulfill({ json: detail }))
  await page.route('**/api/his/v1/encounters/floating-consult-enc/completion', route => route.fulfill({
    json: encounterCompletionPreviewSchema.parse({
      canComplete: false,
      encounterId: detail.encounter.id,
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
  }))

  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('region', { name: '当前患者', exact: true })).toBeVisible()

  // 1. 仅保留 4 个主页签，移除原「问诊记录」页签
  const tabs = page.locator('[data-doctor-region="detail"] [role="tablist"]').first().getByRole('tab', { includeHidden: true })
  await expect(tabs).toHaveCount(4)
  const tabLabels = await tabs.evaluateAll(elements =>
    elements.map(element => ['病历', '诊断', '检验', '处方'].find(label => element.textContent?.includes(label))),
  )
  expect(tabLabels).toEqual(['病历', '诊断', '检验', '处方'])
  await expect(page.getByRole('tab', { name: '问诊记录', exact: true, includeHidden: true })).toHaveCount(0)

  const expectUnoccluded = async (locator: import('@playwright/test').Locator) => {
    const box = await locator.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.width).toBeGreaterThan(0)
    expect(box!.height).toBeGreaterThan(0)
    const hitSelf = await locator.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return hit !== null && (hit === element || element.contains(hit))
    })
    expect(hitSelf).toBe(true)
    return box!
  }

  // 2. 默认处于 C1 收起胶囊态，居中内嵌在底部操作栏与「完诊」按钮同一行，展示最新患者回复与展开按钮
  const actionBar = page.locator('.clinmesh-card-action')
  const pill = actionBar.locator('[data-consultation-pill]')
  await expect(pill).toBeVisible()
  await expect(pill).toHaveAttribute('data-consultation-pill-placement', 'action-bar')
  await expect(pill).toContainText('走快了会闷，停下来休息两分钟能缓解。')
  await expect(page.locator('[data-consultation-pip]')).toHaveCount(0)
  const actionBarBox = (await actionBar.boundingBox())!
  const pillBox = (await pill.boundingBox())!
  const actionEndBox = (await actionBar.locator('.clinmesh-card-action-end').boundingBox())!
  const finishBox = await expectUnoccluded(actionBar.locator('[data-completion-trigger]'))
  await expectUnoccluded(pill.getByRole('button', { name: '展开问诊记录', exact: true }))
  // 1280px 下桌面统一右栏默认开启：胶囊与右侧按钮组严格同行、留足最小间距且不遮挡、不换行
  expect(Math.abs((pillBox.y + pillBox.height / 2) - (finishBox.y + finishBox.height / 2))).toBeLessThanOrEqual(8)
  expect(pillBox.x - actionBarBox.x).toBeGreaterThanOrEqual(16)
  expect(pillBox.width).toBeGreaterThanOrEqual(240)
  expect(actionEndBox.x - (pillBox.x + pillBox.width)).toBeGreaterThanOrEqual(8)
  expect(actionEndBox.x + actionEndBox.width).toBeLessThanOrEqual(actionBarBox.x + actionBarBox.width + 1)
  expect(Math.abs((pillBox.x + pillBox.width / 2) - (actionBarBox.x + actionBarBox.width / 2))).toBeLessThanOrEqual(actionEndBox.width / 2 + 24)
  expect(actionEndBox.height).toBeLessThanOrEqual(44)

  // 收起右栏进入宽主栏（>= 48rem 三列网格）：恢复原左侧距 > 80px 与严格居中、最小间距及无遮挡断言
  await page.getByRole('button', { name: '收起临床助手', exact: true }).first().click()
  await expect(page.getByRole('button', { name: '展开临床助手', exact: true }).first()).toBeVisible()
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const wideActionBarBox = (await actionBar.boundingBox())!
  const widePillBox = (await pill.boundingBox())!
  const wideActionEndBox = (await actionBar.locator('.clinmesh-card-action-end').boundingBox())!
  const wideFinishBox = await expectUnoccluded(actionBar.locator('[data-completion-trigger]'))
  await expectUnoccluded(pill.getByRole('button', { name: '展开问诊记录', exact: true }))
  expect(Math.abs((widePillBox.y + widePillBox.height / 2) - (wideFinishBox.y + wideFinishBox.height / 2))).toBeLessThanOrEqual(8)
  expect(widePillBox.x - wideActionBarBox.x).toBeGreaterThan(80)
  expect(Math.abs((widePillBox.x + widePillBox.width / 2) - (wideActionBarBox.x + wideActionBarBox.width / 2))).toBeLessThanOrEqual(16)
  expect(wideActionEndBox.x - (widePillBox.x + widePillBox.width)).toBeGreaterThanOrEqual(8)
  expect(wideActionEndBox.height).toBeLessThanOrEqual(44)
  await page.getByRole('button', { name: '展开临床助手', exact: true }).first().click()
  await expect(page.getByRole('button', { name: '收起临床助手', exact: true }).first()).toBeVisible()

  // 3. 点击展开 -> 进入 C2 悬浮展开窗（非模态），验证默认尺寸下单行顶栏与收起按钮位于右上角
  await pill.getByRole('button', { name: '展开问诊记录', exact: true }).click()
  const pip = page.locator('[data-consultation-pip]')
  await expect(pip).toBeVisible()
  await expect(pill).toHaveCount(0)
  await expect(pip.getByText('大概三天前开始，活动后更明显。', { exact: true })).toBeVisible()
  const defaultPipBox = (await pip.boundingBox())!
  const defaultHeaderBox = (await pip.locator('[data-consultation-pip-drag]').boundingBox())!
  expect(defaultHeaderBox.height).toBeLessThanOrEqual(44)
  const defaultCollapseBox = await expectUnoccluded(pip.locator('[data-consultation-pip-collapse]'))
  expect(Math.abs((defaultCollapseBox.y + defaultCollapseBox.height / 2) - (defaultHeaderBox.y + defaultHeaderBox.height / 2))).toBeLessThanOrEqual(4)
  expect(defaultPipBox.x + defaultPipBox.width - (defaultCollapseBox.x + defaultCollapseBox.width)).toBeLessThanOrEqual(20)

  // 4. 自由拖动位置并验证坐标变化与 custom 状态
  const initialBox = (await pip.boundingBox())!
  const dragBox = (await pip.locator('[data-consultation-pip-drag]').boundingBox())!
  await page.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(dragBox.x + dragBox.width / 2 + 120, dragBox.y + dragBox.height / 2 - 80, { steps: 6 })
  await page.mouse.up()
  await expect(pip).toHaveAttribute('data-consultation-pip-snap', 'custom')
  const draggedBox = (await pip.boundingBox())!
  expect(draggedBox.x).toBeGreaterThan(initialBox.x + 80)
  expect(draggedBox.y).toBeLessThan(initialBox.y - 40)

  // 5. 右下角缩放尺寸：先拉大再缩到最小，验证顶栏操作区、语音工具栏与输入区无遮挡、无越界且对话区仍有可读高度
  const resizeBox = (await pip.locator('[data-consultation-pip-resize]').boundingBox())!
  await page.mouse.move(resizeBox.x + resizeBox.width / 2, resizeBox.y + resizeBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(resizeBox.x + resizeBox.width / 2 + 60, resizeBox.y + resizeBox.height / 2 + 40, { steps: 5 })
  await page.mouse.up()
  const resizedBox = (await pip.boundingBox())!
  expect(resizedBox.width).toBeGreaterThan(draggedBox.width + 30)
  expect(resizedBox.height).toBeGreaterThan(draggedBox.height + 20)

  const shrinkResizeBox = (await pip.locator('[data-consultation-pip-resize]').boundingBox())!
  await page.mouse.move(shrinkResizeBox.x + shrinkResizeBox.width / 2, shrinkResizeBox.y + shrinkResizeBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(shrinkResizeBox.x - 260, shrinkResizeBox.y - 260, { steps: 6 })
  await page.mouse.up()
  const minPipBox = (await pip.boundingBox())!
  expect(minPipBox.width).toBeLessThanOrEqual(340)
  expect(minPipBox.height).toBeGreaterThanOrEqual(316)
  // 最小尺寸下验证单行顶栏（收起稳稳位于弹窗右上角不折行）、窗口控制副栏单行紧致、语音工具栏与输入区无遮挡、无越界且对话区仍有可读高度
  const minDragHeaderBox = (await pip.locator('[data-consultation-pip-drag]').boundingBox())!
  expect(minDragHeaderBox.height).toBeLessThanOrEqual(44)
  const minMaxBtnBox = await expectUnoccluded(pip.locator('[data-consultation-pip-maximize]'))
  const minCollapseBtnBox = await expectUnoccluded(pip.locator('[data-consultation-pip-collapse]'))
  expect(minCollapseBtnBox.x - (minMaxBtnBox.x + minMaxBtnBox.width)).toBeGreaterThanOrEqual(2)
  expect(Math.abs((minCollapseBtnBox.y + minCollapseBtnBox.height / 2) - (minDragHeaderBox.y + minDragHeaderBox.height / 2))).toBeLessThanOrEqual(4)
  expect(minPipBox.x + minPipBox.width - (minCollapseBtnBox.x + minCollapseBtnBox.width)).toBeLessThanOrEqual(20)
  expect(minMaxBtnBox.x).toBeGreaterThanOrEqual(minPipBox.x)
  expect(minCollapseBtnBox.x + minCollapseBtnBox.width).toBeLessThanOrEqual(minPipBox.x + minPipBox.width + 1)
  const subbarBox = (await pip.locator('[data-consultation-pip-subbar]').boundingBox())!
  expect(subbarBox.height).toBeLessThanOrEqual(34)
  const voiceToolbar = pip.getByRole('toolbar', { name: '问诊语音控制', exact: true })
  const voiceToolbarBox = (await voiceToolbar.boundingBox())!
  expect(voiceToolbarBox.height).toBeLessThanOrEqual(42)
  expect(voiceToolbarBox.x).toBeGreaterThanOrEqual(minPipBox.x)
  expect(voiceToolbarBox.x + voiceToolbarBox.width).toBeLessThanOrEqual(minPipBox.x + minPipBox.width + 1)
  const voiceButtons = voiceToolbar.getByRole('button')
  const voiceButtonYs = await voiceButtons.evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().top)))
  expect(Math.max(...voiceButtonYs) - Math.min(...voiceButtonYs)).toBeLessThanOrEqual(4)
  const scrollerBox = (await pip.locator('[data-agent-consultation]').boundingBox())!
  expect(scrollerBox.y).toBeGreaterThanOrEqual(subbarBox.y + subbarBox.height - 1)
  expect(scrollerBox.height).toBeGreaterThanOrEqual(110)
  const minConsultInputBox = await expectUnoccluded(pip.getByRole('textbox', { name: '向患者提问', exact: true }))
  expect(minConsultInputBox.y + minConsultInputBox.height).toBeLessThanOrEqual(minPipBox.y + minPipBox.height + 1)

  // 6. 窗口控制副栏贴边吸附、精简/轻透与顶栏放大/还原协同
  await pip.locator('[data-consultation-pip-snap-btn="right-bottom"]').click()
  await expect(pip).toHaveAttribute('data-consultation-pip-snap', 'right-bottom')
  const rightBox = (await pip.boundingBox())!
  await pip.locator('[data-consultation-pip-snap-btn="left-bottom"]').click()
  await expect(pip).toHaveAttribute('data-consultation-pip-snap', 'left-bottom')
  const leftBox = (await pip.boundingBox())!
  expect(rightBox.x).toBeGreaterThan(leftBox.x + 150)

  await pip.locator('[data-consultation-pip-compact-btn]').click()
  await expect(pip).toHaveAttribute('data-consultation-pip-compact', 'true')
  const compactBox = (await pip.boundingBox())!
  expect(compactBox.width).toBeLessThanOrEqual(360)
  expect(compactBox.height).toBeLessThanOrEqual(352)
  await pip.locator('[data-consultation-pip-peek-btn]').click()
  await expect(pip).toHaveAttribute('data-consultation-pip-peek', 'true')
  await pip.locator('[data-consultation-pip-peek-btn]').click()
  await expect(pip).toHaveAttribute('data-consultation-pip-peek', 'false')

  await pip.locator('[data-consultation-pip-maximize]').click()
  await expect(pip).toHaveAttribute('data-consultation-pip-maximized', 'true')
  await expect(pip).toHaveAttribute('data-consultation-pip-compact', 'false')
  const maximizedBox = (await pip.boundingBox())!
  const maximizedHeaderBox = (await pip.locator('[data-consultation-pip-drag]').boundingBox())!
  expect(maximizedHeaderBox.height).toBeLessThanOrEqual(44)
  const maximizedCollapseBox = await expectUnoccluded(pip.locator('[data-consultation-pip-collapse]'))
  expect(Math.abs((maximizedCollapseBox.y + maximizedCollapseBox.height / 2) - (maximizedHeaderBox.y + maximizedHeaderBox.height / 2))).toBeLessThanOrEqual(4)
  expect(maximizedBox.x + maximizedBox.width - (maximizedCollapseBox.x + maximizedCollapseBox.width)).toBeLessThanOrEqual(20)
  expect(maximizedBox.width).toBeGreaterThan(minPipBox.width + 100)
  expect(maximizedBox.x).toBeGreaterThanOrEqual(0)
  expect(maximizedBox.y).toBeGreaterThanOrEqual(0)
  expect(maximizedBox.x + maximizedBox.width).toBeLessThanOrEqual(1280)
  expect(maximizedBox.y + maximizedBox.height).toBeLessThanOrEqual(860)
  await expect(pip.getByText('大概三天前开始，活动后更明显。', { exact: true })).toBeVisible()
  await pip.locator('[data-consultation-pip-maximize]').click()
  await expect(pip).toHaveAttribute('data-consultation-pip-maximized', 'false')
  const restoredBox = (await pip.boundingBox())!
  expect(restoredBox.width).toBeLessThanOrEqual(minPipBox.width + 4)

  // 7. 悬浮窗展开时仍可并行编辑背后病历记录，且问诊未发送草稿在收起/再展开后保留
  const historyInput = page.getByLabel('现病史', { exact: true })
  await historyInput.fill('患者近3天活动后胸闷，停步休息约2分钟缓解。')
  await expect(historyInput).toHaveValue('患者近3天活动后胸闷，停步休息约2分钟缓解。')

  const consultInput = pip.getByRole('textbox', { name: '向患者提问', exact: true })
  await consultInput.fill('是否伴夜间阵发性呼吸困难？')
  await pip.getByRole('button', { name: '收起问诊悬浮窗', exact: true }).click()
  await expect(pill).toBeVisible()
  await expect(pip).toHaveCount(0)
  await pill.getByRole('button', { name: '展开问诊记录', exact: true }).click()
  await expect(pip).toBeVisible()
  await expect(pip.getByRole('textbox', { name: '向患者提问', exact: true })).toHaveValue('是否伴夜间阵发性呼吸困难？')

  // 8. 窄视口（< 640px）自动自适应，验证展开窗与收起态操作区均不超出屏幕、无遮挡且可真实输入
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(pip.locator('[data-consultation-pip-resize]')).toHaveCount(0)
  const narrowBox = (await pip.boundingBox())!
  expect(narrowBox.x).toBeGreaterThanOrEqual(0)
  expect(narrowBox.y).toBeGreaterThanOrEqual(0)
  expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(391)
  expect(narrowBox.y + narrowBox.height).toBeLessThanOrEqual(845)
  const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(narrowOverflow).toBeLessThanOrEqual(1)
  const narrowDragHeaderBox = (await pip.locator('[data-consultation-pip-drag]').boundingBox())!
  expect(narrowDragHeaderBox.height).toBeLessThanOrEqual(44)
  const narrowMaxBtnBox = await expectUnoccluded(pip.locator('[data-consultation-pip-maximize]'))
  const narrowCollapseBtnBox = await expectUnoccluded(pip.locator('[data-consultation-pip-collapse]'))
  expect(narrowCollapseBtnBox.x - (narrowMaxBtnBox.x + narrowMaxBtnBox.width)).toBeGreaterThanOrEqual(2)
  expect(Math.abs((narrowCollapseBtnBox.y + narrowCollapseBtnBox.height / 2) - (narrowDragHeaderBox.y + narrowDragHeaderBox.height / 2))).toBeLessThanOrEqual(4)
  expect(narrowCollapseBtnBox.x + narrowCollapseBtnBox.width).toBeLessThanOrEqual(narrowBox.x + narrowBox.width + 1)
  const narrowVoiceBox = (await pip.getByRole('toolbar', { name: '问诊语音控制', exact: true }).boundingBox())!
  expect(narrowVoiceBox.x).toBeGreaterThanOrEqual(narrowBox.x)
  expect(narrowVoiceBox.x + narrowVoiceBox.width).toBeLessThanOrEqual(narrowBox.x + narrowBox.width + 1)
  const narrowInput = pip.getByRole('textbox', { name: '向患者提问', exact: true })
  const narrowInputBox = await expectUnoccluded(narrowInput)
  expect(narrowInputBox.y + narrowInputBox.height).toBeLessThanOrEqual(narrowBox.y + narrowBox.height + 1)
  await narrowInput.fill('窄屏问诊输入验证')
  await expect(narrowInput).toHaveValue('窄屏问诊输入验证')

  // 窄屏收起悬浮窗并收起移动端抽屉后，验证底部胶囊与完诊触发按钮均在视口内、互不重叠且无遮挡可点击
  await pip.locator('[data-consultation-pip-collapse]').click()
  await expect(pill).toBeVisible()
  await expect(pip).toHaveCount(0)
  const rightRail = page.getByRole('complementary', { name: '诊疗建议侧栏', exact: true })
  if (await rightRail.isVisible()) {
    await rightRail.getByRole('button', { name: '收起临床助手', exact: true }).click()
    await expect(rightRail).toBeHidden()
  }
  const narrowPillBox = (await pill.boundingBox())!
  const narrowFinishBox = await expectUnoccluded(actionBar.locator('[data-completion-trigger]'))
  await expectUnoccluded(pill.getByRole('button', { name: '展开问诊记录', exact: true }))
  expect(narrowPillBox.x).toBeGreaterThanOrEqual(0)
  expect(narrowPillBox.x + narrowPillBox.width).toBeLessThanOrEqual(391)
  expect(narrowFinishBox.x).toBeGreaterThanOrEqual(0)
  expect(narrowFinishBox.x + narrowFinishBox.width).toBeLessThanOrEqual(391)
  const horizontalGap = narrowFinishBox.x - (narrowPillBox.x + narrowPillBox.width)
  const verticalGap = narrowFinishBox.y - (narrowPillBox.y + narrowPillBox.height)
  expect(Math.max(horizontalGap, verticalGap)).toBeGreaterThanOrEqual(6)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
  await pill.getByRole('button', { name: '展开问诊记录', exact: true }).click()
  await expect(pip).toBeVisible()
  await expect(pip.getByRole('textbox', { name: '向患者提问', exact: true })).toHaveValue('窄屏问诊输入验证')

  // 9. 在「设置 → 外观」修改悬浮问诊窗默认贴边位置与轻透不透明度，返回工作台验证持久化与实时生效
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.getByRole('button', { name: '用户菜单', exact: true }).click()
  await page.getByRole('menuitem', { name: '设置', exact: true }).click()
  await expect(page.getByTestId('consultation-default-snap-toggle')).toBeVisible()
  await page.getByTestId('consultation-default-snap-toggle').getByRole('button', { name: '右下', exact: true }).click()
  const opacityThumb = page.getByRole('slider', { name: '轻透不透明度滑块', exact: true })
  await opacityThumb.focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(page.getByTestId('consultation-peek-opacity-value')).toHaveText('40%')
  await page.getByRole('button', { name: '临床工作台', exact: true }).click()
  await expect(page.getByRole('region', { name: '当前患者', exact: true })).toBeVisible()
  await expect(pip).toBeVisible()
  await expect(pip).toHaveAttribute('data-consultation-pip-snap', 'right-bottom')
  await expect(pip).toHaveAttribute('data-consultation-pip-peek-opacity', '40')
})

test('长对话悬浮问诊：手动发送文字与语音消息后自动滚动至最底部展示最新消息', async ({ page, browserApp }) => {
  const turns = Array.from({ length: 24 }, (_, index) => {
    const isDoctor = index % 2 === 0
    return {
      actorId: isDoctor ? 'doc-1' : 'pat-1',
      id: `scroll-turn-${index + 1}`,
      kind: 'text' as const,
      messageText: isDoctor
        ? `历史医生问诊第 ${index + 1} 条：请问这段时间活动后胸闷频率如何？`
        : `历史患者回答第 ${index + 1} 条：大概每天上下楼梯时都会有一点发紧。`,
      personaRevision: isDoctor ? null : 1,
      practitionerId: isDoctor ? 'prac-1' : null,
      recordedAt: `2026-08-24T09:${String(index).padStart(2, '0')}:00+08:00`,
      reportReference: null,
      sequence: index + 1,
      source: isDoctor ? 'doctor-typed' as const : 'patient-agent' as const,
      speaker: isDoctor ? 'doctor' as const : 'patient' as const,
    }
  })
  let currentVersion = 25
  const buildDetail = () => doctorCaseDetailSchema.parse({
    registrationNumber: 'CM-OP-20260824-0299',
    allergies: [],
    caseId: 'scroll-consult-case',
    consultation: { turns, version: currentVersion },
    encounter: { id: 'scroll-consult-enc', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: {
      id: 'scroll-consult-pat',
      identifier: 'SYN-SCROLL-1',
      name: '顾建国',
      gender: 'male',
      birthDate: '1962-03-08',
      synthetic: true,
      versionId: '1',
    },
    presentation: {
      chiefComplaint: '反复胸闷两周',
      summary: '反复胸闷两周',
      vitalSigns: {
        temperatureC: 36.5,
        pulseBpm: 78,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 142, diastolicMmHg: 88 },
        oxygenSaturationPct: 98,
      },
    },
    priorFacts: [],
    status: 'first-visit',
    taskId: 'scroll-consult-task',
    taskVersion: '1',
  })

  await page.addInitScript(() => {
    class MockSpeechRecognition {
      lang = 'zh-CN'
      continuous = false
      interimResults = false
      onstart: (() => void) | null = null
      onresult: ((event: { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null = null
      onerror: ((event: { error: string }) => void) | null = null
      onend: (() => void) | null = null
      start() {
        ;(window as unknown as Record<string, unknown>).__latestMockSpeech = this
        this.onstart?.()
      }
      stop() { this.onend?.() }
      abort() {}
      emitFinal(transcript: string) {
        this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] })
      }
    }
    ;(window as unknown as Record<string, unknown>).SpeechRecognition = MockSpeechRecognition
  })

  await page.route('**/api/voice/config', route => route.fulfill({
    json: {
      sttProvider: 'web-speech',
      ttsProvider: 'web-speech',
      sttAvailable: false,
      ttsAvailable: false,
      browserFallbackAllowed: true,
      ttsOptions: [],
      serverTokenConfigured: false,
      defaultVoice: null,
      sampleRate: 16_000,
      voices: [],
    },
  }))
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({
    json: doctorQueueSchema.parse({
      items: [{
        ...buildDetail(),
        arrivedAt: '2026-08-24T09:00:00+08:00',
        encounterId: 'scroll-consult-enc',
        encounterVersion: '1',
        payerType: 'social-insurance',
      }],
      page: 1,
      pageSize: 20,
      total: 1,
      hasNextPage: false,
    }),
  }))
  await page.route('**/api/his/v1/doctor/cases/scroll-consult-case', route => route.fulfill({ json: buildDetail() }))
  await page.route('**/api/his/v1/encounters/scroll-consult-enc/completion', route => route.fulfill({
    json: encounterCompletionPreviewSchema.parse({
      canComplete: false,
      encounterId: 'scroll-consult-enc',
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
  }))
  await page.route('**/api/his/v1/encounters/scroll-consult-enc/actions/ask-consultation-question', async route => {
    const body = route.request().postDataJSON() as { input: { message: string } }
    const doctorTurn = {
      actorId: 'doc-1',
      id: `scroll-turn-${turns.length + 1}`,
      kind: 'text' as const,
      messageText: body.input.message,
      personaRevision: null,
      practitionerId: 'prac-1',
      recordedAt: '2026-08-24T09:30:00+08:00',
      reportReference: null,
      sequence: turns.length + 1,
      source: 'doctor-typed' as const,
      speaker: 'doctor' as const,
    }
    const patientTurn = {
      actorId: 'pat-1',
      id: `scroll-turn-${turns.length + 2}`,
      kind: 'text' as const,
      messageText: `最新回复（对应：${body.input.message}）：最高血压到过 158/96。`,
      personaRevision: 1,
      practitionerId: null,
      recordedAt: '2026-08-24T09:30:05+08:00',
      reportReference: null,
      sequence: turns.length + 2,
      source: 'patient-agent' as const,
      speaker: 'patient' as const,
    }
    turns.push(doctorTurn, patientTurn)
    currentVersion += 2
    await route.fulfill({
      json: {
        auditId: `audit-scroll-${currentVersion}`,
        data: { caseId: 'scroll-consult-case', consultationVersion: currentVersion, doctorTurn, patientTurn },
        effects: [],
        requestId: `req-scroll-${currentVersion}`,
        warnings: [],
      },
    })
  })

  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('region', { name: '当前患者', exact: true })).toBeVisible()

  await page.getByRole('button', { name: '展开问诊记录', exact: true }).click()
  const pip = page.locator('[data-consultation-pip]')
  const viewport = pip.locator('[data-slot="message-scroller-viewport"]')
  await expect(pip).toBeVisible()
  await expect.poll(async () => viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(8)

  // 1. 先手动滚动到最顶部，再发送文字消息 -> 应自动滚回最底部展示最新回复
  await viewport.evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }))
    el.scrollTop = 0
  })
  await expect.poll(async () => viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(200)

  await pip.getByRole('textbox', { name: '向患者提问', exact: true }).fill('平时血压最高到多少？')
  await pip.getByRole('button', { name: '向患者提问', exact: true }).click()
  const textReply = pip.getByText('最新回复（对应：平时血压最高到多少？）：最高血压到过 158/96。', { exact: true })
  await expect(textReply).toBeVisible()
  await expect.poll(async () => viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(8)
  await expect(pip.locator('button[data-direction="end"]')).toHaveAttribute('data-active', 'false')

  // 2. 再次滚动到顶部，再通过语音听写发送消息 -> 同样自动滚回最底部展示最新回复
  await viewport.evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }))
    el.scrollTop = 0
  })
  await expect.poll(async () => viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(200)

  await pip.getByTestId('voice-continuous-btn').click()
  await page.evaluate(() => {
    const rec = (window as unknown as Record<string, { emitFinal: (t: string) => void }>).__latestMockSpeech
    rec?.emitFinal('平时吃什么降压药？')
  })
  const voiceReply = pip.getByText('最新回复（对应：平时吃什么降压药？）：最高血压到过 158/96。', { exact: true })
  await expect(voiceReply).toBeVisible()
  await expect.poll(async () => viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(8)
  await expect(pip.locator('button[data-direction="end"]')).toHaveAttribute('data-active', 'false')
})
