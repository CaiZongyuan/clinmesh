import { existsSync } from 'node:fs'
import { test, expect } from './fixtures.ts'
import { issueDoctorImagingOrPathologyRequest, openDoctorFirstVisit, readDoctorBillingCase, startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { openOutpatientReportReaderWorkspace, payForReports } from './outpatient-report-reader.journey.ts'

test('门诊医生签发申请并缴费后，助手操作当前 CT 的重建控件，已阅保持待确认', async ({ page, webRoot }) => {
  test.skip(!existsSync(new URL('../.medical-spatial/ct-stack.js', import.meta.url)), '需要安装 Medical Spatial 浏览器 SDK')
  test.setTimeout(120000)
  const app = await startInvestigationBillingServer(webRoot, true, { includeCt: true })
  try {
    await openDoctorFirstVisit(page, app)
    const requestId = await issueDoctorImagingOrPathologyRequest(page, 'imaging', true)
    await payForReports(page, app, [{ requestId, kind: 'imaging', name: '胸部 CT 平扫' }])
    const kinds = ['imaging.accept-request', 'imaging.start-request', 'imaging.report-request']
    for (let i = 0; i < 10; i++) if (await app.runtime.dispatcher.dispatchOnce({ kinds }) === undefined) break
    const before = await readDoctorBillingCase(page, app)
    expect(before.imagingRequests?.requests[0]?.status).toBe('reported')
    await openOutpatientReportReaderWorkspace(page, { app, before }, async () => { await page.reload() })
    await page.getByRole('button', { name: '阅读：胸部 CT 平扫', exact: true }).click()
    for (const name of ['多平面阅片', '冠状位', '三维重建', '-300 HU', '侧视']) {
      const button = page.getByRole('button', { name, exact: true })
      await expect(button).toBeEnabled()
      await button.scrollIntoViewIfNeeded()
      const ok = await page.evaluate(async label => {
        const bridge = window.__clinmeshAgent!
        const target = bridge.scopedSnapshot().find(control => control.label === label)
        return target && (await bridge.act({ steps: [{ ref: target.ref, action: 'press' }] })).result.ok
      }, name)
      expect(ok, name).toBe(true)
    }
    await expect(page.getByTestId('surface-3d-canvas')).toBeVisible()
    await expect(page.getByRole('button', { name: '侧视', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '医疗影像', exact: true }).click()
    await expect(page).toHaveURL(url => url.pathname === '/imaging')
    await expect(page.getByRole('button', { name: '最近查看的检查' })).toBeVisible()
    await expect(page.getByRole('button', { name: '多平面阅片' })).toBeVisible()
    await page.getByRole('button', { name: '演示 CT · 合成体模' }).click()
    await page.getByRole('button', { name: '三维重建' }).click()
    await expect(page.getByRole('button', { name: '侧视', exact: true })).toBeEnabled()
    const after = await readDoctorBillingCase(page, app)
    expect(after.imagingRequests?.requests[0]?.status).toBe('reported')
    expect(after.imagingRequests?.requests[0]?.report?.acknowledgement).toBeUndefined()
  } finally { await app.close() }
})
