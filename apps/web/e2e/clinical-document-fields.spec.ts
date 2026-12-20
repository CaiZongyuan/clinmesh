import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { z } from 'zod'
import { sourceArtifactHash } from '../../server/src/modules/case-simulation/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'

test('restores independent histories across cases and protects unsaved allergy text', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'agent-runtime'],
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
    const readChangeset = async (caseId: string) => readClinicalChangesetResponseSchema.parse(await (await page.request.get(
      `${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(caseId)}`,
    )).json())
    const readNotePayload = async (caseId: string) => (
      (await readChangeset(caseId)).changeset?.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')?.payload
    )
    const select = (caseId: string) => page.locator(`[data-agent-selection="${caseId}"]`).click()
    const family = page.getByLabel('家族史', { exact: true })
    const allergy = page.getByLabel('过敏史', { exact: true })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await select(first.outpatientCaseId)
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('tab', { name: '在诊', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await openWorkspaceTab(page, '病历记录')
    const advice = page.getByRole('region', { name: '诊疗建议' })
    await expect(advice).toBeVisible()
    await expect(advice.getByRole('textbox')).toHaveCount(0)
    await page.getByRole('button', { name: '助手对话', exact: true }).click()
    const draft = page.getByRole('complementary', { name: '诊疗建议侧栏' }).getByRole('textbox').first()
    await draft.fill('整理病史，先不要发送')
    await page.getByRole('button', { name: '诊疗建议', exact: true }).click()
    await expect(advice).toBeVisible()
    await expect(draft).toBeHidden()
    await page.getByRole('button', { name: '助手对话', exact: true }).click()
    await expect(draft).toHaveValue('整理病史，先不要发送')
    await page.getByRole('button', { name: '诊疗建议', exact: true }).click()
    await expect(page.getByRole('button', { name: '保存病历草稿', exact: true })).toHaveCount(0)
    for (const name of ['家族史', '月经史', '孕产史']) {
      await expect(page.getByLabel(name, { exact: true })).toHaveCount(0)
      await page.getByRole('button', { name, exact: true }).click()
    }
    const firstForm = page.getByRole('form', { name: '结构化病历', exact: true })
    for (const label of ['月经史', '孕产史']) {
      await expect(firstForm.getByText(label, { exact: true })).toHaveCount(1)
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
    expect(Math.abs(chiefBox.width - hpiBox.width)).toBeLessThanOrEqual(1)
    expect(chiefBox.y).toBeLessThan(hpiBox.y)
    expect(Math.abs(chiefBox.width - followUpBox.width)).toBeLessThanOrEqual(1)
    expect(menstrualBox.y).toBeLessThan(obstetricBox.y)
    expect(allergyBox.y).toBeLessThan(menstrualBox.y)
    expect(menstrualBox.y).toBeLessThan(examBox.y)
    for (const label of ['月经史', '孕产史']) {
      await firstForm.getByRole('button', { name: '收起' + label, exact: true }).click()
      await expect(page.getByLabel(label, { exact: true })).not.toBeVisible()
    }
    for (const label of ['月经史', '孕产史']) await firstForm.getByRole('button', { name: label, exact: true }).click()
    const chief = page.getByLabel('主诉', { exact: true })
    const examOffsetBeforeFill = (await exam.boundingBox())!.y - (await chief.boundingBox())!.y
    await page.getByLabel('月经史', { exact: true }).fill('患者自述月经不规律。')
    await page.getByLabel('孕产史', { exact: true }).fill('患者自述从未妊娠。')
    await page.getByLabel('孕产史', { exact: true }).blur()
    await expect(firstForm.getByRole('button', { name: '收起月经史', exact: true })).toHaveCount(0)
    const examOffsetAfterFill = (await exam.boundingBox())!.y - (await chief.boundingBox())!.y
    expect(Math.abs(examOffsetAfterFill - examOffsetBeforeFill)).toBeLessThanOrEqual(0.5)
    await allergy.fill('医生记录：药物待核实。')
    await allergy.blur()
    await expect.poll(async () => (await readNotePayload(first.outpatientCaseId))?.allergyHistory).toBe('医生记录：药物待核实。')
    await expect(page.locator('[data-clinical-document-update]')).toHaveCount(0)
    await page.route('**/api/his/v1/clinical-changesets/actions/edit', route => route.fulfill({
      status: 503,
      json: { error: { code: 'SERVICE_UNAVAILABLE', message: 'Synthetic save failure' } },
    }), { times: 1 })
    const failedSave = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/clinical-changesets/actions/edit') && response.status() === 503)
    await family.fill('家族情况待问诊。')
    await family.blur()
    await failedSave
    await expect(family).toHaveValue('家族情况待问诊。')
    await expect(page.getByRole('button', { name: '重试保存', exact: true })).toBeVisible()
    await family.fill('家族情况待问诊。')
    await family.blur()
    expect((await readNotePayload(first.outpatientCaseId))?.familyHistory).toBeUndefined()
    await page.getByRole('button', { name: '重试保存', exact: true }).click()
    await expect.poll(async () => (await readNotePayload(first.outpatientCaseId))?.familyHistory).toBe('家族情况待问诊。')
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await select(second.outpatientCaseId)
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('tab', { name: '在诊', exact: true, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
    await openWorkspaceTab(page, '病历记录')
    await page.getByRole('button', { name: '家族史', exact: true }).click()
    await expect(family).toHaveValue('')
    await expect(allergy).toHaveValue('')
    for (const label of ['月经史', '孕产史']) {
      await expect(page.getByLabel(label, { exact: true })).not.toBeVisible()
    }
    const documentForm = page.getByRole('form', { name: '结构化病历', exact: true })
    await expect(documentForm.locator('summary')).toHaveCount(0)
    await expect(documentForm.getByText(/可留空|默认免填/)).toHaveCount(0)
    for (const label of ['月经史', '孕产史']) {
      await expect(documentForm.getByRole('button', { name: label, exact: true })).toHaveCount(0)
      await expect(documentForm.getByLabel(label, { exact: true })).toHaveCount(0)
    }
    await family.fill('男性病例补充说明。')
    await family.blur()
    await expect(documentForm.getByRole('button', { name: '收起家族史', exact: true })).toHaveCount(0)
    await expect.poll(async () => (await readNotePayload(second.outpatientCaseId))?.familyHistory).toBe('男性病例补充说明。')
    await expect.poll(async () => (await readNotePayload(second.outpatientCaseId))?.menstrualHistory).toBeUndefined()
    await page.getByRole('tab', { name: '在诊', exact: true }).click()
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(family).toHaveValue('家族情况待问诊。')
    await expect(allergy).toHaveValue('医生记录：药物待核实。')
    await expect(page.getByLabel('月经史', { exact: true })).toHaveValue('患者自述月经不规律。')
    await expect(page.getByLabel('孕产史', { exact: true })).toHaveValue('患者自述从未妊娠。')
    await select(second.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(family).toHaveValue('男性病例补充说明。')
    await expect(page.getByText('月经史', { exact: true })).toHaveCount(0)
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await page.reload()
    await openWorkspaceTab(page, '病历记录')
    await expect(page.getByLabel('月经史', { exact: true })).toHaveValue('患者自述月经不规律。')
    await expect(page.getByLabel('孕产史', { exact: true })).toHaveValue('患者自述从未妊娠。')
    await family.fill('')
    await family.blur()
    await expect.poll(async () => (await readNotePayload(first.outpatientCaseId))?.familyHistory).toBeUndefined()
    await page.reload()
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await page.getByRole('button', { name: '家族史', exact: true }).click()
    await expect(family).toHaveValue('')
    await allergy.fill('医生更新后的过敏核对。')
    await allergy.blur()
    await expect.poll(async () => (await readNotePayload(first.outpatientCaseId))?.allergyHistory).toBe('医生更新后的过敏核对。')
    await select(second.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(allergy).toHaveValue('')
    await select(first.outpatientCaseId)
    await openWorkspaceTab(page, '病历记录')
    await expect(allergy).toHaveValue('医生更新后的过敏核对。')
  } finally { await server.close() }
})
