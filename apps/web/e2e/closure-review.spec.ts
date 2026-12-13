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

test('W4-7a 完诊后合成检验回报，工作列表与顶栏打开同一版本，核对后同步消项', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot, false, { codedWhiteBloodCellCount: true })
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
  } finally { await app.close() }
})
