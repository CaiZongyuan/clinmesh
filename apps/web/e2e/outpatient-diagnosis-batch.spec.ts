import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { expect } from '@playwright/test'
import { test, runOutpatientDiagnosisBatchJourney } from './outpatient-diagnosis-batch.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

for (const width of [1600, 390]) test(`两诊断连续加入、主次调整、冲突保留与单轨签批 ${width}px`, async ({ page, browserApp, consultationCase }) => {
  await page.setViewportSize({ width, height: 1000 })
  await runOutpatientDiagnosisBatchJourney({ page, browserApp, consultationCase })
})

test('主诊断被真实服务明确拒绝后保留备注供修正并重新签批', async ({ page, browserApp, consultationCase }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  await runOutpatientDiagnosisBatchJourney({ page, browserApp, consultationCase, rejection: 'primary' })
})

test('待签批诊断清空失败保留输入，重试成功并退出重登后不再出现', async ({ page, browserApp, consultationCase }) => {
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  const login = async () => {
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(browserApp.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
  }
  await page.goto(`${browserApp.origin}/consultation`)
  await login()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)
  await openWorkspaceTab(page, '诊断')

  const readDiagnosisGroup = async () => {
    const res = await page.request.get(
      `${browserApp.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(consultationCase.outpatientCaseId)}`,
    )
    expect(res.status()).toBe(200)
    return readClinicalChangesetResponseSchema.parse(await res.json()).changeset?.groups
      .find(g => g.groupKind === 'diagnosis-set' && g.status === 'draft')
  }

  await page.getByRole('button', { name: '添加诊断', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择诊断', exact: true })
  await composer.getByRole('button', { name: '选择 发热，未特指 R50.9', exact: true }).click()
  await composer.getByLabel('诊断备注', { exact: true }).fill('合成诊断：显式丢弃后不应恢复。')
  await composer.getByRole('button', { name: '加入诊断', exact: true }).click()
  await composer.getByRole('button', { name: '完成选择', exact: true }).click()
  await expect.poll(async () => Array.isArray((await readDiagnosisGroup())?.payload.items) ? (await readDiagnosisGroup())!.payload.items : []).toHaveLength(1)

  const pending = page.getByRole('region', { name: '待签批诊断清单', exact: true })
  await expect(pending).toContainText('发热，未特指')

  const endpoint = '**/api/his/v1/clinical-changesets/actions/edit'
  await page.route(endpoint, route => route.fulfill({
    status: 409,
    json: { error: { code: 'WORKFLOW_CONFLICT', message: 'Synthetic clear conflict' } },
  }), { times: 1 })
  await page.getByRole('button', { name: '清空待签批诊断', exact: true }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(pending).toContainText('发热，未特指')
  expect(Array.isArray((await readDiagnosisGroup())?.payload.items)).toBe(true)

  await page.unroute(endpoint)
  await page.getByRole('button', { name: '清空待签批诊断', exact: true }).click()
  await expect.poll(async () => await readDiagnosisGroup()).toBeUndefined()
  await expect(pending).not.toContainText('发热，未特指')

  await page.getByRole('button', { name: '用户菜单', exact: true }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await login()
  await openQueue(page)
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await closeQueue(page)
  await openWorkspaceTab(page, '诊断')
  await expect(pending).not.toContainText('发热，未特指')
  expect(await readDiagnosisGroup()).toBeUndefined()
})
