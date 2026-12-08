import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'
import { collapseFloatingConsultation, openFloatingConsultation } from './workspace-tabs.fixture.ts'

test('outpatient ambient consultation copilot incrementally updates EMR, protects manual edits, supports bidirectional locate/revert, and executes recommended follow-up questions', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      async completeJson(input) {
        if (input.schemaName === 'patient_persona') {
          return { content: JSON.stringify(persona), model: input.model }
        }
        throw new Error(`Unexpected direct provider call: ${input.schemaName}`)
      },
    },
  })

  try {
    await startConsultationCase(server.runtime, server.password, server.origin)

    // 1. Sign in as outpatient doctor and enable Mock Mode via Settings -> Models
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    await page.goto(`${server.origin}/settings/models`)
    await expect(page.getByRole('heading', { name: '模型与服务商（BYOK 与 Mock 模式）', exact: true })).toBeVisible()
    await page.getByRole('switch', { name: '演示 / Mock 模式' }).click()
    await expect(page.locator('[data-clinmesh-mock-badge]')).toBeVisible()

    // 2. Open outpatient consultation case and start first visit
    await page.goto(`${server.origin}/consultation`)
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByText('张琴', { exact: true }).first().click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toHaveCount(0)

    // 3. Expand right clinician assistant sidebar, verify ambient toggle defaults OFF in standard mode, and toggle ON
    await page.getByRole('button', { name: '展开临床助手', exact: true }).click()
    const sidebar = page.locator('[data-clinmesh-assistant-sidebar]')
    await expect(sidebar).toBeVisible()

    const ambientToggle = sidebar.getByTestId('assistant-ambient-toggle')
    await expect(ambientToggle).toBeVisible()
    await expect(ambientToggle).toHaveAttribute('aria-pressed', 'false')
    await ambientToggle.click()
    await expect(ambientToggle).toHaveAttribute('aria-pressed', 'true')

    // Verify narrow sidebar width (320px) keeps header title, icon actions, and ambient bar non-overlapping
    const resizer = sidebar.getByRole('separator', { name: '调整临床助手侧栏宽度' })
    await resizer.focus()
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('ArrowRight')
    }
    const titleBox = await sidebar.getByTestId('assistant-session-title').boundingBox()
    const actionsBox = await sidebar.getByTestId('assistant-header-actions').boundingBox()
    const ambientBarBox = await sidebar.getByTestId('assistant-ambient-bar').boundingBox()
    const ambientToggleBox = await ambientToggle.boundingBox()
    expect(titleBox).not.toBeNull()
    expect(actionsBox).not.toBeNull()
    expect(ambientBarBox).not.toBeNull()
    expect(ambientToggleBox).not.toBeNull()
    expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(actionsBox!.x + 1)
    expect(ambientBarBox!.y).toBeGreaterThanOrEqual(actionsBox!.y + actionsBox!.height - 1)
    expect(ambientToggleBox!.x + ambientToggleBox!.width).toBeLessThanOrEqual(ambientBarBox!.x + ambientBarBox!.width + 1)

    // 4. Record baseline EMR fields and manually edit allergyHistory to verify clinician-edit protection
    const hpiTextarea = page.locator('[data-clinical-document-field="historyOfPresentIllness"] textarea')
    const physicalExamTextarea = page.locator('[data-clinical-document-field="physicalExamination"] textarea')
    const allergyTextarea = page.locator('[data-clinical-document-field="allergyHistory"] textarea')

    await expect(hpiTextarea).toBeVisible()
    const baselineHpi = await hpiTextarea.inputValue()
    const baselineVitals = await physicalExamTextarea.inputValue()
    expect(baselineVitals).toContain('°C')

    const manualAllergyText = '青霉素皮疹史（医生手录）'
    await allergyTextarea.fill(manualAllergyText)
    await expect(allergyTextarea).toHaveValue(manualAllergyText)

    // 5. Ask patient via floating consultation widget -> patient replies -> ambient sync auto-updates EMR & emits chips
    const consultationPanel = await openFloatingConsultation(page)
    const initialConsultTurnCount = await consultationPanel.locator('[data-agent-consultation-message]').count()
    await consultationPanel.getByRole('textbox', { name: '向患者提问', exact: true }).fill('您不舒服多久了，起身时会更明显吗？')
    await consultationPanel.getByRole('button', { name: '向患者提问', exact: true }).click()
    await expect.poll(
      async () => await consultationPanel.locator('[data-agent-consultation-message]').count(),
      { timeout: 15_000 },
    ).toBeGreaterThanOrEqual(initialConsultTurnCount + 2)

    // Verify right sidebar shows compact ambient timeline banner and actionable suggestion chips without raw marker leak
    await expect(sidebar.getByTestId('assistant-ambient-trigger').first()).toBeVisible({ timeout: 15_000 })
    await expect(sidebar.getByTestId('assistant-ambient-suggestions').first()).toBeVisible({ timeout: 15_000 })
    // Verify recording spinner clears cleanly back to idle once ambient turn completes
    await expect(page.locator('[data-consultation-ambient-syncing]')).toHaveCount(0, { timeout: 10_000 })
    const sidebarText = await sidebar.innerText()
    expect(sidebarText).not.toContain('<!--CLINMESH_AMBIENT_EVENT')

    // Verify left EMR historyOfPresentIllness auto-updated while manual allergyHistory and objective vitals stay protected
    await expect.poll(async () => await hpiTextarea.inputValue(), { timeout: 15_000 }).not.toBe(baselineHpi)
    await expect(allergyTextarea).toHaveValue(manualAllergyText)
    await expect(physicalExamTextarea).toHaveValue(baselineVitals)

    // Verify inline EMR provenance controls appear for historyOfPresentIllness
    const locateSourceBtn = page.getByTestId('emr-provenance-locate-historyOfPresentIllness')
    const revertBtn = page.getByTestId('emr-provenance-revert-historyOfPresentIllness')
    await expect(locateSourceBtn).toBeVisible({ timeout: 10_000 })
    await expect(revertBtn).toBeVisible()

    // 6. Collapse C2 floating consultation window, click "定位原话" -> C2 auto-expands, highlights source turn, shows "← 已写入" pill
    await collapseFloatingConsultation(page)
    await expect(page.locator('[data-consultation-pip]')).toHaveCount(0)

    await locateSourceBtn.click()
    await expect(page.locator('[data-consultation-pip]')).toBeVisible()
    await expect(page.locator('[data-ambient-turn-highlighted="true"]')).toBeVisible()
    await expect(page.getByTestId('consultation-turn-written-field-historyOfPresentIllness')).toBeVisible()

    // 7. Click "撤回" -> reverts historyOfPresentIllness back to baseline and hides provenance bar
    await collapseFloatingConsultation(page)
    await revertBtn.click()
    await expect(hpiTextarea).toHaveValue(baselineHpi, { timeout: 10_000 })
    await expect(page.getByTestId('emr-provenance-bar-historyOfPresentIllness')).toHaveCount(0)

    // 8. Click an actionable "ask-patient" recommended follow-up chip -> sends question directly to patient
    const askChip = sidebar.locator('[data-ambient-action-kind="ask-patient"]').first()
    await expect(askChip).toBeVisible()
    const beforeTurnCount = await page.locator('[data-agent-consultation-message]').count()
    await openFloatingConsultation(page)
    const expandedBeforeTurnCount = await page.locator('[data-agent-consultation-message]').count()
    expect(expandedBeforeTurnCount).toBeGreaterThanOrEqual(beforeTurnCount)

    await askChip.click()
    await expect.poll(
      async () => await page.locator('[data-agent-consultation-message]').count(),
      { timeout: 15_000 },
    ).toBeGreaterThanOrEqual(expandedBeforeTurnCount + 2)
  } finally {
    await server.close()
  }
})
