import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'
import { signChangesetInWorkspace } from './outpatient-order-gate.fixture.ts'

test('confirms specialty visit classification, signs and revises clinical documents with contextual histories', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal'],
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: { async completeJson() {
      return { content: JSON.stringify(persona), model: 'synthetic' }
    } },
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    const started = await startConsultationCase(server.runtime, server.password, server.origin)
    server.runtime.database.driver.prepare(`UPDATE outpatient_catalog SET code = 'GYN' WHERE kind = 'department'
      AND item_id = (SELECT department_id FROM outpatient_case WHERE case_id = ?)`)
      .run(started.outpatientCaseId)
    const read = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
      `${server.origin}/api/his/v1/doctor/cases/${started.outpatientCaseId}`)).json())
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByText('张琴', { exact: true }).first().click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('tab', { name: '在诊', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await openWorkspaceTab(page, '病历记录')
    await page.getByRole('button', { name: '家族史', exact: true }).click()
    await expect(page.getByLabel('家族史', { exact: true })).toHaveValue('')
    await expect(page.getByLabel('过敏史', { exact: true })).toHaveValue('')
    expect((await read()).clinicalHistory).toMatchObject({ visitKind: 'unknown', requiredFields: [] })
    await expect(page.locator('[data-clinical-document-field="chiefComplaint"] [data-required-indicator]')).toHaveText('*')
    await expect(page.locator('[data-clinical-document-field="familyHistory"] [data-required-indicator]')).toHaveCount(0)
    for (const field of ['月经史', '孕产史']) {
      await page.getByRole('button', { name: field, exact: true }).click()
      const input = page.getByLabel(field, { exact: true })
      await expect(input).not.toHaveAttribute('required', '')
      await expect(page.locator('[data-clinical-document-field]').filter({ has: input }).locator('[data-required-indicator]')).toHaveCount(0)
    }
    const confirmClassification = async (kind: '初诊' | '随访／复诊') => {
      await page.getByRole('button', { name: '核实文书类型', exact: true }).click()
      const classification = page.getByRole('dialog', { name: '核实文书类型', exact: true })
      await classification.getByRole('button', { name: kind, exact: true }).click()
      await classification.getByLabel('核实依据', { exact: true }).fill(`医生已核实本次为${kind}。`)
      await classification.getByRole('button', { name: '核实文书类型', exact: true }).click()
      await expect(classification).toHaveCount(0)
    }
    await confirmClassification('随访／复诊')
    expect((await read()).clinicalHistory).toMatchObject({ visitKind: 'follow-up', requiredFields: [] })
    await confirmClassification('初诊')
    expect((await read()).clinicalHistory).toMatchObject({ visitKind: 'initial', requiredFields: ['menstrualHistory', 'obstetricHistory'] })
    for (const label of ['月经史', '孕产史']) {
      const field = page.getByLabel(label, { exact: true })
      await expect(field).toHaveValue('')
      await expect(field).toHaveAttribute('required', '')
      await expect(page.locator('[data-clinical-document-field]').filter({ has: field }).locator('[data-required-indicator]')).toHaveText('*')
    }
    const readNotePayload = async () => {
      const parsed = readClinicalChangesetResponseSchema.parse(await (await page.request.get(
        `${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(started.outpatientCaseId)}`,
      )).json())
      return parsed.changeset?.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')?.payload
    }
    await page.getByLabel('家族史', { exact: true }).fill('父亲患高血压，患者自述。')
    await page.getByLabel('过敏史', { exact: true }).fill('青霉素用药后皮疹，患者自述。')
    await page.getByLabel('现病史', { exact: true }).fill('')
    await page.getByLabel('现病史', { exact: true }).blur()
    await expect.poll(async () => (await readNotePayload())?.familyHistory).toBe('父亲患高血压，患者自述。')
    await page.reload()
    await openWorkspaceTab(page, '病历记录')
    await expect(page.getByLabel('家族史', { exact: true })).toHaveValue('父亲患高血压，患者自述。')
    await expect(page.getByLabel('过敏史', { exact: true })).toHaveValue('青霉素用药后皮疹，患者自述。')
    const hpiText = '患者自述：头晕一周了。\n患者自述：站起来时更明显。'
    await page.getByLabel('现病史', { exact: true }).fill(hpiText)
    for (const [label, text] of [
      ['主诉', '头晕一周。'], ['既往史', '既往高血压。'], ['体格检查', '查体未见明显异常。'],
      ['辅助检查', '暂无检查。'], ['评估', '继续评估。'], ['处置', '门诊随访。'], ['随访', '加重时及时就诊。'],
    ]) await page.getByLabel(label!, { exact: true }).fill(text!)
    await page.getByLabel('随访', { exact: true }).blur()
    // 妇科初诊未填月经史/孕产史时，底栏签批预演返回拦截提示并禁止确认签批。
    const signBar = page.locator('[data-changeset-sign-bar="true"]')
    await expect(signBar.getByRole('button', { name: '核对门诊病历', exact: true })).toBeEnabled()
    await signBar.getByRole('button', { name: '核对门诊病历', exact: true }).click()
    const blockedDialog = page.getByRole('alertdialog', { name: '签署前核对' })
    await expect(blockedDialog).toBeVisible()
    const preview = blockedDialog.getByRole('article')
    await expect(preview).toContainText('头晕一周。')
    await expect(preview).toContainText('加重时及时就诊。')
    await expect(preview.getByLabel('医生签字栏')).toContainText('待签署')
    await expect(blockedDialog.getByRole('button', { name: /^签(?:发|署)/ })).toBeDisabled()
    await blockedDialog.getByRole('button', { name: '返回修改', exact: true }).click()
    await expect(blockedDialog).toHaveCount(0)

    await page.getByLabel('月经史', { exact: true }).fill('患者自述已绝经。')
    await page.getByLabel('孕产史', { exact: true }).fill('患者自述孕2产2。')
    await page.getByLabel('孕产史', { exact: true }).blur()
    await signChangesetInWorkspace(page, { expectedGroups: 1 })
    await expect.poll(async () => (await read()).clinicalDocument!.signed.length).toBe(1)
    expect((await read()).clinicalDocument!.signed[0]!.content.historyOfPresentIllness).toBe(hpiText)
    expect((await read()).clinicalDocument!.signed[0]!.content).toMatchObject({
      menstrualHistory: '患者自述已绝经。', obstetricHistory: '患者自述孕2产2。',
      familyHistory: '父亲患高血压，患者自述。', allergyHistory: '青霉素用药后皮疹，患者自述。',
    })
    await expect(page.getByRole('button', { name: '打印病历', exact: true })).toBeVisible()
    await page.getByRole('button', { name: '修改病历', exact: true }).click()
    const history = page.getByRole('region', { name: '签署历史', exact: true })
    await expect(history).toHaveCount(0)
    await expect(page.getByLabel('家族史', { exact: true })).toHaveValue('父亲患高血压，患者自述。')
    await expect(page.getByLabel('过敏史', { exact: true })).toHaveValue('青霉素用药后皮疹，患者自述。')
    await expect(page.getByLabel('月经史', { exact: true })).toHaveValue('患者自述已绝经。')
    await expect(page.getByLabel('孕产史', { exact: true })).toHaveValue('患者自述孕2产2。')

    await page.getByLabel('家族史', { exact: true }).fill('')
    await page.getByLabel('过敏史', { exact: true }).fill('过敏药物待进一步核实。')
    await page.getByLabel('过敏史', { exact: true }).blur()
    await expect(history).toHaveCount(0)
    await expect(page.getByLabel('家族史', { exact: true })).toHaveValue('')
    await expect(page.getByLabel('过敏史', { exact: true })).toHaveValue('过敏药物待进一步核实。')
    await signChangesetInWorkspace(page, { expectedGroups: 1 })
    await expect.poll(async () => (await read()).clinicalDocument!.signed.length).toBe(2)
    expect((await read()).clinicalDocument!.signed.map(document => ({ familyHistory: document.content.familyHistory, allergyHistory: document.content.allergyHistory })))
      .toEqual([
        { familyHistory: '父亲患高血压，患者自述。', allergyHistory: '青霉素用药后皮疹，患者自述。' },
        { familyHistory: '', allergyHistory: '过敏药物待进一步核实。' },
      ])
    await expect(history.locator('summary').nth(0)).toContainText('第 2 次签署')
    await expect(history.locator('summary').nth(0)).toContainText('当前生效')
    await expect(history.locator('details[open]')).toHaveCount(0)

    const secondHistory = history.locator('summary').filter({ hasText: '第 1 次签署' })
    await secondHistory.click()
    await expect(history.locator('details[open] [data-clinical-document-field="familyHistory"]')).toContainText('父亲患高血压，患者自述。')
    await page.getByLabel('家族史', { exact: true }).fill('第三版补充家族史。')
    await secondHistory.click()
    await expect(page.getByLabel('家族史', { exact: true })).toHaveValue('第三版补充家族史。')
    await page.getByLabel('家族史', { exact: true }).blur()
    await signChangesetInWorkspace(page, { expectedGroups: 1 })
    await expect.poll(async () => (await read()).clinicalDocument!.signed.length).toBe(3)
    await page.reload()
    await openWorkspaceTab(page, '病历记录')
    const summaries = history.locator('summary')
    await expect(summaries).toHaveCount(3)
    for (const [index, version] of [3, 2, 1].entries()) await expect(summaries.nth(index)).toContainText(`第 ${version} 次签署`)
    await expect(history.locator('details[open]')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '打印病历', exact: true })).toBeVisible()
    await page.getByRole('button', { name: '修改病历', exact: true }).click()
    await expect(page.getByLabel('家族史', { exact: true })).toHaveValue('第三版补充家族史。')
    await page.getByLabel('家族史', { exact: true }).fill('尚未提交的第四版家族史。')
    for (const summary of await summaries.all()) await summary.click()
    await expect(history.locator('details[open]')).toHaveCount(3)
    const versions = history.locator('details')
    await expect(versions.nth(0).locator('[data-clinical-document-field="familyHistory"]')).toContainText('第三版补充家族史。')
    await expect(versions.nth(1).locator('[data-clinical-document-field="familyHistory"]')).toContainText('未记录')
    await expect(versions.nth(2).locator('[data-clinical-document-field="familyHistory"]')).toContainText('父亲患高血压，患者自述。')
    await expect(versions.nth(2).locator('[data-clinical-document-field="allergyHistory"]')).toContainText('青霉素用药后皮疹，患者自述。')
    await expect(page.getByLabel('家族史', { exact: true })).toHaveValue('尚未提交的第四版家族史。')
    await page.setViewportSize({ width: 900, height: 800 })
    expect(await history.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    const recordSection = page.locator('[data-changeset-section="record"]')
    expect(await recordSection.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    const familyBounds = await page.getByLabel('家族史', { exact: true }).boundingBox()
    const historyBounds = await history.boundingBox()
    expect(familyBounds!.y + familyBounds!.height).toBeLessThan(historyBounds!.y)
    expect(errors).toEqual([])
  } finally { await server.close() }
})
