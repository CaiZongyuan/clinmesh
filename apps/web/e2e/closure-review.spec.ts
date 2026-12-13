import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { randomUUID } from 'node:crypto'
import { encounterCompletionResponseSchema } from '@clinmesh/contracts/his'
import { reviewResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { test, expect } from './fixtures.ts'
import { issueDoctorLaboratoryRequest, openDoctorFirstVisit, readDoctorBillingCase, startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { signChangesetInWorkspace } from './outpatient-order-gate.fixture.ts'
import { payForReports } from './outpatient-report-reader.journey.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { openQueue, closeQueue } from './queue-overlay.fixture.ts'

test('W4-7a 完诊后合成检验回报，工作列表与顶栏打开同一版本，核对后同步消项', async ({ page, webRoot, browser }, testInfo) => {
  const patientRoot = testInfo.outputPath('patient')
  await build({ root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)), envDir: false, logLevel: 'silent',
    build: { outDir: patientRoot, emptyOutDir: true } })
  const app = await startInvestigationBillingServer(webRoot, false, { codedWhiteBloodCellCount: true, patientRoot })
  try {
    await openDoctorFirstVisit(page, app)
    const name = '合成白细胞计数'
    const requestId = await issueDoctorLaboratoryRequest(page, { query: '白细胞', name, code: '0100101A' })
    await openWorkspaceTab(page, '处方')
    await page.getByRole('button', { name: '无需用药', exact: true }).click()
    await signChangesetInWorkspace(page, { expectedGroups: 1 })
    await payForReports(page, app, [{ name, requestId, kind: 'laboratory' }])
    const read = () => readDoctorBillingCase(page, app)
    const post = async (path: string, input: unknown, versions = {}) => {
      const { encounter } = await read()
      const response = await page.request.post(app.origin + '/api/his/v1/' + path, {
        headers: { origin: app.origin, 'idempotency-key': randomUUID(), ...await currentRoleHeader(page, app.origin) },
        data: { expectedVersions: { [`Encounter/${encounter.id}`]: encounter.versionId, ...versions }, input },
      })
      expect(response.status(), await response.text()).toBe(200)
      return response.json()
    }
    const before = await read()
    const note = before.clinicalDocument!.signed[0]!
    await post(`clinical-documents/${note.compositionId}/actions/revise`, {
      document: { ...note.content, assessment: '已开立白细胞计数，结果待回。' }, reason: '更新完诊前检查安排',
    }, { [`Composition/${note.compositionId}`]: note.compositionVersion })
    const completed = encounterCompletionResponseSchema.parse(await post(`encounters/${before.encounter.id}/actions/complete`, {}))
    expect(completed.data.encounterId).toBe(before.encounter.id)
    const kinds = ['laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request']
    for (const kind of kinds) {
      const event = await app.runtime.dispatcher.dispatchOnce({ kinds: [kind] })
      expect(event?.status, kind).toBe('completed')
    }
    const after = await read()
    expect(after.patient.id).toBe(before.patient.id)
    expect(after.encounter.id).toBe(before.encounter.id)
    const request = after.laboratoryRequests?.requests.find(row => row.id === requestId)
    expect(request?.status, request?.generationError?.code).toBe('reported')
    const report = request!.report!
    expect(report).toMatchObject({
      diagnosticReportId: expect.stringMatching(/\S/),
      diagnosticReportVersion: '1',
    })
    await page.reload()
    const bell = page.getByRole('button', { name: '本人事项 1', exact: true })
    const list = page.getByRole('region', { name: '本人事项', exact: true })
    const dialog = page.getByRole('dialog', { name: /报告复核/ })
    const verify = async () => {
      await expect(dialog).toContainText(report.diagnosticReportId + ' · v' + report.diagnosticReportVersion)
      await expect(dialog).toContainText('11.2')
    }
    await expect(bell).toBeVisible()
    await openQueue(page)
    await list.getByRole('button', { name: /报告复核/ }).click()
    await verify()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await closeQueue(page)
    await bell.click()
    await page.getByRole('dialog', { name: '本人事项' }).getByRole('button', { name: /报告复核/ }).click()
    await verify()
    const receipt = page.waitForResponse(response => response.url().endsWith('/actions/review'))
    await dialog.getByRole('button', { name: '确认本人已核对' }).click()
    const reviewed = reviewResponseSchema.parse(await (await receipt).json()).data
    expect(reviewed).toMatchObject({
      reportId: report.diagnosticReportId, reportVersion: Number(report.diagnosticReportVersion),
    })
    await expect(bell).toHaveCount(0)
    await expect(list).toHaveCount(0)
    const actions = page.getByRole('dialog', { name: '闭环签批' })
    await openQueue(page)
    const approvals = page.getByRole('region', { name: '待签批闭环' })
    const target = { name: `闭环签批 · ${reviewed.patientId} · ${reviewed.closureId}`, exact: true }
    await expect(approvals.getByRole('button')).toHaveCount(2)
    await approvals.getByRole('button', target).click()
    await expect(actions).toContainText(reviewed.closureId)
    await expect(actions).toContainText(report.diagnosticReportId)
    await actions.getByLabel('结果说明').fill('合成检验结果说明')
    await actions.getByLabel('下一步').fill('电话联系')
    await actions.getByRole('button', { name: '保存动作组' }).click()
    await expect(actions.getByRole('button', { name: '预演动作组' })).toBeEnabled()
    await page.keyboard.press('Escape')
    await closeQueue(page)
    await page.getByRole('button', { name: '闭环签批 2', exact: true }).click()
    await actions.getByRole('button', target).click()
    await expect(actions).toContainText(reviewed.closureId)
    await expect(actions).toContainText('合成检验结果说明')
    await actions.getByRole('button', { name: '预演动作组' }).click()
    const applied = page.waitForResponse(response => response.url().endsWith('/actions/apply'))
    await actions.getByRole('button', { name: '本人签批' }).click()
    const signed = await applied
    expect(signed.status()).toBe(200)
    expect(new URL(signed.url()).pathname).toBe(`/api/his/v1/longitudinal/closures/${reviewed.closureId}/actions/apply`)
    await expect(actions).toContainText('等待告知')
    const issue = actions.getByRole('button', { name: '签发患者结果入口' })
    await expect(issue).toHaveAttribute('data-agent-confirm', /.+/)
    await issue.click()
    const link = actions.getByLabel('一次性患者链接')
    const entry = await link.inputValue()
    if (!entry.startsWith(app.origin + '/p/results#')) throw new Error('缺少检查结果入口')
    expect(await page.evaluate(url => JSON.stringify([localStorage, sessionStorage]).includes(url.split('#')[1]!), entry)).toBe(false)
    const patient = await browser.newPage({ viewport: { width: 360, height: 740 } })
    try {
      const entryToken = entry.split('#')[1]!
      let exchangeAttempt = 0
      await patient.route('**/api/patient-channel/exchange', async route => {
        exchangeAttempt++
        if (exchangeAttempt === 1) return route.abort()
        if (exchangeAttempt === 2) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '服务暂不可用' } }) })
        return route.fallback()
      })
      try { await patient.goto(entry) } catch { throw new Error('患者入口导航失败') }
      await patient.getByLabel('出生日期').fill('1970-01-01')
      await patient.getByRole('button', { name: '核对并查看' }).click()
      await expect(patient.getByRole('status')).toContainText('无法完成核对')
      expect(await patient.evaluate(token => JSON.stringify([window.history.state, sessionStorage, localStorage]).includes(token), entryToken)).toBe(false)
      await patient.getByLabel('出生日期').fill('1970-01-01')
      await patient.getByRole('button', { name: '核对并查看' }).click()
      await expect(patient.getByRole('status')).toContainText('无法完成核对')
      await expect(patient.getByRole('status')).not.toContainText('核对未通过')
      await patient.unrouteAll({ behavior: 'wait' })
      await patient.getByLabel('出生日期').fill('1970-01-01')
      await patient.getByRole('button', { name: '核对并查看' }).click()
      const card = patient.getByRole('article').filter({ hasText: '合成检验结果说明' })
      await expect(card).toContainText('第 1 版')
      await card.getByRole('button', { name: '确认已知晓本次说明' }).click()
      await expect(card).toContainText('已确认知晓本次说明')
      await page.reload()
      await openQueue(page)
      await page.getByText('已结束闭环告知记录 1').click()
      await page.getByRole('button', { name: reviewed.patientId + ' · ' + reviewed.closureId, exact: true }).click()
      const history = page.getByRole('dialog', { name: '已结束闭环告知记录' })
      await expect(history).toContainText('患者已确认知晓')
      await expect(history).toContainText(report.diagnosticReportId + ' v1')
      await expect(history).toContainText('合成检验结果说明')
      await expect(history).not.toContainText('等待告知')
      const renew = history.getByRole('button', { name: '签发患者结果入口' })
      await renew.click()
      await expect(history.getByLabel('一次性患者链接')).toBeVisible()
      await expect(patient.getByText('请联系医院重新获取链接。')).toBeVisible()
      const renewed = await history.getByLabel('一次性患者链接').inputValue()
      try { await patient.goto(renewed) } catch { throw new Error('重新签发入口导航失败') }
      await patient.getByLabel('出生日期').fill('1970-01-01')
      await patient.getByRole('button', { name: '核对并查看' }).click()
      await expect(card).toContainText('已确认知晓本次说明')
      const admin = await browser.newPage()
      try {
        const login = await admin.request.post(app.origin + '/api/auth/sign-in/email', {
          headers: { origin: app.origin }, data: { email: 'admin@demo.clinmesh.local', password: app.password },
        })
        expect(login.status()).toBe(200)
        const lab = (await read()).laboratoryRequests!.requests.find(item => item.id === requestId)!
        const corrected = await admin.request.post(app.origin + '/api/his/v1/laboratory-requests/' + lab.id +
          '/reports/' + report.diagnosticReportId + '/actions/correct', {
          headers: { origin: app.origin, 'idempotency-key': randomUUID(), ...await currentRoleHeader(admin, app.origin) },
          data: { expectedVersions: { ['DiagnosticReport/' + report.diagnosticReportId]: report.diagnosticReportVersion },
            input: { expectedRequestVersion: lab.version, reason: '合成复查', conclusion: '复查白细胞',
              results: report.results.map(({ code }) => ({ code, value: 8.1 })) } },
        })
        expect(corrected.status()).toBe(200)
      } finally { await admin.close() }
      await expect(patient.getByText('暂无已放行的说明')).toBeVisible()
      await expect(card).toHaveCount(0)
      await page.reload()
      await openQueue(page)
      await expect(approvals.getByRole('button', target)).toContainText('待追回')
    } finally { await patient.close() }
  } finally { await app.close() }
})
