import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { createDiseasePackPreloadE2eResponder, createDiseasePackPreloadTestOptions, PRELOAD_E2E_PATIENT_REPLY, SYNTHETIC_PRELOAD_PACK_ID } from '../../server/tests/fixtures/disease-pack-preload-e2e.ts'
import { expect, test } from './fixtures.ts'
import { collapseFloatingConsultation, openFloatingConsultation } from './workspace-tabs.fixture.ts'

test('preloads a possible disease pathway during real outpatient dialogue, shares it with the header, and persists dismissal without confirming a diagnosis', async ({ page, webRoot }, testInfo) => {
  const fixture = await createDiseasePackPreloadTestOptions()
  const server = await startBrowserServer(webRoot, {
    ...fixture.options,
    mockResponder: createDiseasePackPreloadE2eResponder(),
    mockTokensPerSecond: 10_000,
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      async completeJson(input) {
        if (input.schemaName === 'patient_persona') return { content: JSON.stringify(persona), model: input.model }
        throw new Error(`Unexpected direct provider call: ${input.schemaName}`)
      },
    },
  }).catch(async error => {
    await fixture.close()
    throw error
  })
  try {
    const started = await startConsultationCase(server.runtime, server.password, server.origin)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.goto(`${server.origin}/settings/models`)
    await page.getByRole('switch', { name: '演示 / Mock 模式' }).click()
    await expect(page.locator('[data-clinmesh-mock-badge]')).toBeVisible()
    await page.goto(`${server.origin}/consultation`)
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByText('张琴', { exact: true }).first().click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '展开临床助手', exact: true }).click()
    const sidebar = page.locator('[data-clinmesh-assistant-sidebar]')
    await sidebar.getByTestId('assistant-ambient-toggle').click()
    await expect(sidebar.getByTestId('assistant-ambient-toggle')).toHaveAttribute('aria-pressed', 'true')

    const consultation = await openFloatingConsultation(page)
    await consultation.getByRole('textbox', { name: '向患者提问', exact: true }).fill('请说说这次胸部不舒服的情况。')
    await consultation.getByRole('button', { name: '向患者提问', exact: true }).click()
    await expect(consultation.getByText(PRELOAD_E2E_PATIENT_REPLY, { exact: true })).toBeVisible()
    const candidate = sidebar.getByTestId(`disease-pack-preload-${SYNTHETIC_PRELOAD_PACK_ID}`)
    await expect(candidate).toBeVisible({ timeout: 15_000 })
    await expect(candidate.getByText('待排 · 已预加载')).toBeVisible()
    await expect(page.getByRole('dialog', { name: '专病包', exact: true })).toHaveCount(0)
    await collapseFloatingConsultation(page)
    if (process.env.CLINMESH_CAPTURE_PRELOAD_EVIDENCE === '1') {
      await page.screenshot({ path: testInfo.outputPath('preload-record.png') })
    }

    const readRuntime = async () => {
      const response = await page.request.get(`${server.origin}/api/his/v1/outpatient/cases/${started.outpatientCaseId}/disease-packs`)
      expect(response.ok()).toBe(true)
      return diseasePackRuntimeBundleSchema.parse(await response.json())
    }
    const runtime = await readRuntime()
    const preload = runtime.preloads?.find(item => item.packId === SYNTHETIC_PRELOAD_PACK_ID)
    expect(preload).toBeDefined()
    expect(runtime.packs.find(item => item.packId === SYNTHETIC_PRELOAD_PACK_ID)?.activationStatus).toBe('inactive')
    const detailResponse = await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${started.outpatientCaseId}`)
    expect(doctorCaseDetailSchema.parse(await detailResponse.json()).diagnosis?.confirmation).toBeUndefined()

    await candidate.getByRole('button', { name: '查阅排查指南', exact: true }).click()
    const guidelineDrawer = page.getByRole('dialog', { name: '待排专病指南核对', exact: true })
    await expect(guidelineDrawer).toBeVisible()
    await expect(guidelineDrawer.getByText('合成胸痛问诊资料（仅供自动化测试）', { exact: true })).toBeVisible()
    await expect(guidelineDrawer.getByText('原文已核验 · 零AI调用', { exact: true })).toBeVisible()
    await guidelineDrawer.getByText('查看经核验指南原文段落 (1)', { exact: true }).click()
    await expect(guidelineDrawer.getByText('SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL · 合成胸痛问诊资料', { exact: true })).toBeVisible()
    await expect(guidelineDrawer.locator('blockquote')).toContainText('SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL')
    await guidelineDrawer.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(guidelineDrawer).toHaveCount(0)
    await expect(candidate).toBeVisible()

    const patientSource = preload!.sourceRefs.find(source => source.speaker === 'patient')!
    await candidate.getByRole('button', { name: `查看第 ${patientSource.sequence} 轮原话`, exact: true }).click()
    await expect(page.locator('[data-consultation-pip]')).toBeVisible()
    await expect(page.locator('[data-ambient-turn-highlighted="true"]')).toContainText(PRELOAD_E2E_PATIENT_REPLY)
    await collapseFloatingConsultation(page)
    await page.getByRole('button', { name: /专病包.*待排 1/ }).click()
    const popover = page.getByRole('dialog', { name: '专病包', exact: true })
    await expect(popover.getByTestId(`disease-pack-preload-${SYNTHETIC_PRELOAD_PACK_ID}`)).toBeVisible()
    await popover.getByRole('button', { name: '本次忽略', exact: true }).click()
    await expect(candidate).toHaveCount(0)
    await expect(popover.getByTestId(`disease-pack-preload-${SYNTHETIC_PRELOAD_PACK_ID}`)).toHaveCount(0)
    await page.keyboard.press('Escape')
    expect((await readRuntime()).preloads ?? []).toHaveLength(0)

    await page.reload()
    await expect(page.locator('[data-consultation-ambient-syncing]')).toHaveCount(0)
    expect((await readRuntime()).preloads ?? []).toHaveLength(0)
    const currentDetail = await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${started.outpatientCaseId}`)
    expect(doctorCaseDetailSchema.parse(await currentDetail.json()).diagnosis?.confirmation).toBeUndefined()
  } finally {
    try { await server.close() }
    finally { await fixture.close() }
  }
})
