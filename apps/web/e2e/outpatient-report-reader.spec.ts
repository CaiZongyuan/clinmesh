import { randomUUID } from 'node:crypto'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { encounterCompletionResponseSchema } from '@clinmesh/contracts/his'
import { currentRoleHeader } from './request-role.ts'
import { test, expect } from './fixtures.ts'
import { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { openOutpatientReportReaderWorkspace, makeNextOutpatientStudyUnavailable, prepareOutpatientReportReader, runOutpatientReportReaderJourney } from './outpatient-report-reader.journey.ts'

test('门诊医生在检验页行内抽屉展开第一份签发报告，仅记录已展开报告的查看而不弹出弹窗', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot, true, { includeCbc: true })
  try {
    const subject = await prepareOutpatientReportReader(page, app)
    const reportsRegion = page.getByRole('region', { name: /^报告 3 份/ })
    await reportsRegion.getByRole('button', { name: /^阅读：/ }).first().click()
    await expect(page.getByRole('dialog', { name: '本次报告', exact: true })).toHaveCount(0)
    const rows = reportsRegion.getByRole('listitem')
    await expect(rows).toHaveCount(3)
    // 从排序后的第一份开始行内展开并记录查看，其余未展开的两份保持「待查看」。
    await expect(reportsRegion.getByRole('article', { name: '当前报告全文', exact: true })).toHaveCount(1)
    await expect(rows.filter({ hasText: '已查看待复核' })).toHaveCount(1)
    await expect(rows.filter({ hasText: '待查看' })).toHaveCount(2)
    expect(subject.reports).toHaveLength(3)
  } finally { await app.close() }
})

test('真实三份报告连续阅读后逐项记录同次查看，刷新保留查看记录且不改写诊断与报告版本', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  const app = await startInvestigationBillingServer(webRoot, true, { includeCbc: true })
  const errors: string[] = [], pixels: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route(/\/blocks\/|\/tiles\//, async route => { pixels.push(new URL(route.request().url()).pathname); await route.abort('blockedbyclient') })
  try {
    const subject = await prepareOutpatientReportReader(page, app)
    await runOutpatientReportReaderJourney(page, subject)
    expect(errors).toEqual([])
    expect(pixels).toEqual([])
  } finally { await app.close() }
})

test('门诊连续阅读可重读暂不可用的影像，成功显示前不记录查看且不直接写已阅', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  const app = await startInvestigationBillingServer(webRoot, true)
  const ackWrites: string[] = []
  const viewWrites: Array<{ reportId: string; version: string }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/actions/acknowledge')) ackWrites.push(request.url())
    if (request.method() === 'POST' && request.url().endsWith('/reports/actions/view')) {
      const body = request.postDataJSON() as { input?: { reportId: string; version: string } }
      if (body.input) viewWrites.push(body.input)
    }
  })
  try {
    const subject = await prepareOutpatientReportReader(page, app, { mixed: true })
    const report = subject.reports.find(item => item.kind === 'imaging')!
    await makeNextOutpatientStudyUnavailable(page)
    const reportsRegion = page.getByRole('region', { name: /^报告 3 份/ })
    const imagingRow = reportsRegion.getByRole('listitem').filter({ hasText: report.name })
    await imagingRow.getByRole('button', { name: `阅读：${report.name}`, exact: true }).click()
    await expect(imagingRow.getByRole('button', { name: '重新读取影像或切片', exact: true })).toBeVisible()
    await expect(imagingRow).toContainText('待查看')
    expect(viewWrites.some(item => item.reportId === report.diagnosticReportId)).toBe(false)
    await imagingRow.getByRole('button', { name: '重新读取影像或切片', exact: true }).click()
    await expect(imagingRow).toContainText('已查看待复核')
    await expect.poll(() => viewWrites.some(item => item.reportId === report.diagnosticReportId && item.version === report.version)).toBe(true)
    expect(ackWrites).toEqual([])
  } finally { await app.close() }
})

test('DR-08 完诊核对定位唯一未查看报告并随签署一并复核三份当前版本', async ({ page, webRoot }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const app = await startInvestigationBillingServer(webRoot, true, { includeCbc: true })
  try {
    const subject = await prepareOutpatientReportReader(page, app)
    const { encounter, caseId } = subject.before
    const headers = { origin: app.origin, ...await currentRoleHeader(page, app.origin) }
    const post = async (path: string, data: object) => {
      const response = await page.request.post(app.origin + '/api/his/v1/' + path, {
        headers: { ...headers, 'idempotency-key': randomUUID() }, data,
      })
      expect(response.status(), await response.text()).toBe(200)
    }
    await post(`encounters/${encounter.id}/medication-conclusion/actions/confirm-no-medication`, {
      expectedVersions: { [`Encounter/${encounter.id}`]: encounter.versionId }, input: { expectedDraftVersion: 0 },
    })
    await openOutpatientReportReaderWorkspace(page, subject, async () => { await page.reload() })
    const reportsRegion = page.getByRole('region', { name: /^报告 3 份/ })
    const reader = page.getByRole('dialog', { name: '本次报告' })
    const [first, second, last] = subject.reports
    if (!first || !second || !last) throw new Error('缺少本次报告')
    await reportsRegion.getByRole('button', { name: '阅读：' + first.name }).click()
    await expect(reportsRegion.getByRole('listitem').filter({ hasText: first.name })).toContainText('已查看待复核')
    await reportsRegion.getByRole('button', { name: '阅读：' + second.name }).click()
    await expect(reportsRegion.getByRole('listitem').filter({ hasText: second.name })).toContainText('已查看待复核')
    await expect(page.getByRole('region', { name: '报告 3 份 · 待查看 1' })).toBeVisible()
    const complete = page.getByRole('button', { name: /^完诊核对 / })
    await complete.click()
    const dialog = page.getByRole('dialog', { name: '完诊核对' })
    const missing = dialog.getByRole('button', { name: '还差：查看' + last.name })
    await expect(missing).toBeVisible()
    const checks = dialog.getByRole('list', { name: '完诊条件' })
    await expect(checks.getByRole('listitem').filter({ hasText: '报告' })).toContainText('1 份未查看')
    expect((await missing.boundingBox())!.x).toBeGreaterThan((await dialog.getByRole('button', { name: '返回', exact: true }).boundingBox())!.x)
    await missing.click()
    await expect(reader.getByRole('button', { name: '打开报告：' + last.name })).toContainText('已查看待复核')
    await reader.getByRole('button', { name: '关闭阅读窗口' }).click()
    // 医生放弃自动整理的病历修订，只剩报告待复核。
    const subjectPath = 'clinical-changesets?subjectKind=outpatient&subjectId=' + caseId
    const response = await page.request.get(app.origin + '/api/his/v1/' + subjectPath, { headers })
    const draft = readClinicalChangesetResponseSchema.parse(await response.json()).changeset!
    const note = draft.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')!
    expect(note.reportSummary?.sources).toHaveLength(3)
    await post('clinical-changesets/actions/edit', { input: {
      subjectKind: 'outpatient', subjectId: caseId, expectedRev: draft.rev,
      edits: [{ action: 'discard-group', groupKind: note.groupKind, groupId: note.groupId }],
    } })
    await openOutpatientReportReaderWorkspace(page, subject, async () => { await page.reload() })
    await complete.click()
    await expect(dialog.getByRole('region', { name: '已查看待复核' }).getByRole('button', { name: /^回看/ })).toHaveCount(3)
    const sign = dialog.getByRole('button', { name: '签署并完诊' })
    await expect(sign).toBeEnabled()
    const conditions = checks.getByRole('listitem')
    await expect(conditions).toHaveCount(5)
    await expect(conditions.nth(0)).toContainText('主诊断')
    await expect(conditions.nth(0)).toContainText('已确认')
    await expect(conditions.nth(1)).toContainText('门诊病历第 1 版')
    await expect(conditions.nth(2)).toContainText('用药结论无需用药')
    await expect(conditions.nth(3)).toContainText('外院资料')
    await expect(conditions.nth(4)).toContainText('报告已复核 0/3')
    await expect(checks.getByLabel('已完成', { exact: true })).toHaveCount(5)
    const receipt = page.waitForResponse(response => response.url().endsWith('/actions/complete'))
    await sign.click()
    const result = encounterCompletionResponseSchema.parse(await (await receipt).json())
    expect(result.data.status).toBe('completed')
    expect(result.effects.filter(effect => effect.reference.startsWith('ReportAcknowledgement/'))).toHaveLength(3)
  } finally { await app.close() }
})
