import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { sourceArtifactHash } from '../../server/src/modules/case-simulation/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'

test('restores independent histories across cases and protects unsaved allergy text', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    syntheaProvider: new class extends StubSyntheaProvider {
      generated = 0
      override async generate() {
        const corpus = await super.generate()
        const sources = corpus.sources.map(source => {
          const raw = z.object({ entry: z.array(z.object({ resource: z.record(z.string(), z.unknown()) }).passthrough()) }).passthrough().parse(source.raw)
          raw.entry.find(entry => entry.resource.resourceType === 'Patient')!.resource.name = [{ text: `合成患者${++this.generated}` }]
          raw.entry.find(entry => entry.resource.resourceType === 'Patient')!.resource.gender = this.generated === 1 ? 'female' : 'male'
          return { ...source, raw, hash: sourceArtifactHash(raw) }
        })
        return { ...corpus, sources }
      }
    }(),
    chatCompletionsProvider: {
      async completeJson() {
        return { content: JSON.stringify(persona), model: 'synthetic' }
      }
    },
  })
  try {
    const first = await startConsultationCase(server.runtime, server.password, server.origin)
    const second = await startConsultationCase(server.runtime, server.password, server.origin)
    expect(second.outpatientCaseId).not.toBe(first.outpatientCaseId)
    const read = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
      `${server.origin}/api/his/v1/doctor/cases/${first.outpatientCaseId}`)).json())
    const select = (caseId: string) => page.locator(`[data-agent-selection="${caseId}"]`).click()
    const family = page.getByLabel('家族史', { exact: true })
    const allergy = page.getByLabel('过敏史', { exact: true })
    const save = page.getByRole('button', { name: '保存病历草稿', exact: true })
    const unsaved = page.getByText('有未保存修改，请保存草稿。', { exact: true })
    const saved = page.getByText('病历草稿已保存', { exact: true })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await select(first.outpatientCaseId)
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('tab', { name: '在诊', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await openWorkspaceTab(page, '病历记录')
    await expect(unsaved).toHaveCount(0)
    await page.getByLabel('月经史', { exact: true }).fill('患者自述月经不规律。')
    await page.getByLabel('孕产史', { exact: true }).fill('患者自述从未妊娠。')
    await family.fill('家族情况待问诊。')
    await allergy.fill('医生记录：药物待核实。')
    await expect(unsaved).toBeVisible()
    await expect(page.locator('[data-clinical-document-update]')).toHaveCount(0)
    await page.route('**/clinical-document/draft', route => route.fulfill({
      status: 503,
      json: { error: { code: 'SERVICE_UNAVAILABLE', message: 'Synthetic save failure' } },
    }), { times: 1 })
    const failedSave = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/clinical-document/draft') && response.status() === 503)
    await save.click()
    await failedSave
    await expect(save).toBeEnabled()
    await expect(unsaved).toBeVisible()
    await expect(family).toHaveValue('家族情况待问诊。')
    await save.click()
    await expect.poll(async () => (await read()).clinicalDocument?.draft?.familyHistory).toBe('家族情况待问诊。')
    await expect(unsaved).toHaveCount(0)
    await expect(saved).toBeVisible()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await select(second.outpatientCaseId)
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('tab', { name: '在诊', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await openWorkspaceTab(page, '病历记录')
    await expect(family).toHaveValue('')
    await expect(allergy).toHaveValue('')
    for (const label of ['月经史', '孕产史']) {
      await expect(page.getByLabel(label, { exact: true })).not.toBeVisible()
    }
    const documentForm = page.getByRole('form', { name: '结构化病历', exact: true })
    await expect(documentForm.locator('summary')).toHaveCount(0)
    await expect(documentForm.getByText(/可留空|默认免填/)).toHaveCount(0)
    await documentForm.getByRole('button', { name: /展开/ }).click()
    const disclosure = documentForm.locator('[data-reproductive-history-disclosure="expanded"]')
    for (const label of ['月经史', '孕产史']) {
      await expect(disclosure.getByText(label, { exact: true })).toHaveCount(1)
      await expect(page.getByLabel(label, { exact: true })).toBeVisible()
      await expect(page.getByLabel(label, { exact: true })).toHaveValue('')
      await expect(page.getByLabel(label, { exact: true })).not.toHaveAttribute('required', '')
    }
    const chiefBox = (await page.getByLabel('主诉', { exact: true }).boundingBox())!
    const hpiBox = (await page.getByLabel('现病史', { exact: true }).boundingBox())!
    const allergyBox = (await allergy.boundingBox())!
    const menstrualBox = (await page.getByLabel('月经史', { exact: true }).boundingBox())!
    const obstetricBox = (await page.getByLabel('孕产史', { exact: true }).boundingBox())!
    const exam = page.getByLabel('体格检查', { exact: true })
    const examBox = (await exam.boundingBox())!
    const followUpBox = (await page.getByLabel('随访', { exact: true }).boundingBox())!
    // A4 公文结构化病历单中，主诉、现病史与随访均采用同宽行内填写岛；月经史与孕产史展开后同行双列对齐。
    expect(Math.abs(chiefBox.width - hpiBox.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(chiefBox.width - followUpBox.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(menstrualBox.y - obstetricBox.y)).toBeLessThanOrEqual(1)
    expect(allergyBox.y).toBeLessThan(menstrualBox.y)
    expect(menstrualBox.y).toBeLessThan(examBox.y)
    await disclosure.getByRole('button', { name: '收起', exact: true }).click()
    for (const label of ['月经史', '孕产史']) {
      await expect(page.getByLabel(label, { exact: true })).not.toBeVisible()
    }
    await expect(unsaved).toHaveCount(0)
    await documentForm.getByRole('button', { name: /展开/ }).click()
    const chief = page.getByLabel('主诉', { exact: true })
    const examOffsetBeforeFill = (await exam.boundingBox())!.y - (await chief.boundingBox())!.y
    await page.getByLabel('月经史', { exact: true }).fill('男性病例补充说明。')
    await expect(disclosure.getByRole('button', { name: '收起', exact: true })).toHaveCount(0)
    const examOffsetAfterFill = (await exam.boundingBox())!.y - (await chief.boundingBox())!.y
    expect(Math.abs(examOffsetAfterFill - examOffsetBeforeFill)).toBeLessThanOrEqual(0.5)
    await save.click()
    await expect(unsaved).toHaveCount(0)
    await expect(saved).toBeVisible()
    await page.getByRole('tab', { name: '在诊', exact: true }).click()
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(family).toHaveValue('家族情况待问诊。')
    await expect(allergy).toHaveValue('医生记录：药物待核实。')
    await expect(page.getByLabel('月经史', { exact: true })).toHaveValue('患者自述月经不规律。')
    await expect(page.getByLabel('孕产史', { exact: true })).toHaveValue('患者自述从未妊娠。')
    await select(second.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(page.getByLabel('月经史', { exact: true })).toHaveValue('男性病例补充说明。')
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await page.reload()
    await openWorkspaceTab(page, '病历记录')
    await expect(page.getByLabel('月经史', { exact: true })).toHaveValue('患者自述月经不规律。')
    await expect(page.getByLabel('孕产史', { exact: true })).toHaveValue('患者自述从未妊娠。')
    await family.fill('')
    await expect(unsaved).toBeVisible()
    await expect(saved).toHaveCount(0)
    await family.fill('家族情况待问诊。')
    await expect(unsaved).toHaveCount(0)
    await family.fill('')
    await expect(unsaved).toBeVisible()
    await save.click()
    await expect.poll(async () => (await read()).clinicalDocument?.draft?.familyHistory).toBe('')
    await expect(unsaved).toHaveCount(0)
    await page.reload()
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(family).toHaveValue('')
    await expect(unsaved).toHaveCount(0)
    await allergy.fill('医生未保存的过敏核对。')
    await expect(unsaved).toBeVisible()
    await select(second.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(unsaved).toHaveCount(0)
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(allergy).toHaveValue('医生未保存的过敏核对。')
    await expect(unsaved).toBeVisible()
  } finally { await server.close() }
})
