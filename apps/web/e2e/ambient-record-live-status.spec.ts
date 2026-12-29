import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

test('A7 后台整理实时状态迁移 idle -> running -> failed 并原地点击重试更新病历草稿（无需刷新页面或切换页签）', async ({ page, webRoot }) => {
  let gateActive = false
  let controlledAttempt = 0
  let releaseSecondAttempt: (() => void) | undefined
  let firstAttemptStarted: (() => void) | undefined
  let releaseFirstAttempt: (() => void) | undefined
  const firstStartedPromise = new Promise<void>(resolve => { firstAttemptStarted = resolve })

  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'voice'],
    syntheaProvider: new StubSyntheaProvider(),
    consultationModel: 'controlled-a7',
    patientPersonaModel: 'controlled-a7',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'patient_persona') {
          return { model: input.model, content: JSON.stringify(persona) }
        }
        if (input.schemaName === 'consultation_history_increment') {
          return { model: input.model, content: JSON.stringify({ changes: [] }) }
        }
        if (input.schemaName === 'doctor_recommendations') {
          return {
            model: input.model,
            content: JSON.stringify({
              judgment: '待补充病史',
              questions: [],
              missing: [],
              candidateIds: [],
              citedGuidelineIds: [],
              keyEvidenceIds: [],
            }),
          }
        }
        if (input.schemaName === 'background_draft') {
          if (!gateActive) {
            return { model: input.model, content: JSON.stringify({ summaryZh: '初始化核对完毕', proposals: [] }) }
          }
          controlledAttempt += 1
          if (controlledAttempt === 1) {
            firstAttemptStarted?.()
            await new Promise<void>(resolve => { releaseFirstAttempt = resolve })
            throw new Error('upstream-timeout')
          }
          await new Promise<void>(resolve => { releaseSecondAttempt = resolve })
          return {
            model: input.model,
            content: JSON.stringify({
              summaryZh: '已整理现病史',
              proposals: [{
                field: 'presentIllness',
                value: '快走后胸口发闷，休息五分钟缓解。',
                rationale: '整合诊间面对面原话',
                sourceQuote: '快走后胸口发闷，休息五分钟缓解。',
                sourceKind: 'consultation',
              }],
            }),
          }
        }
        return { model: input.model, content: JSON.stringify({}) }
      },
    },
  })

  try {
    const started = await startConsultationCase(server.runtime, server.password, server.origin)
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByText('张琴', { exact: true }).first().click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await openWorkspaceTab(page, '病历')
    await server.runtime.agentRuntime.ambientTrigger?.waitForIdle(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      started.outpatientCaseId,
    )

    const panel = page.getByTestId('face-to-face-scribe-panel')
    if (!await panel.isVisible()) {
      const expand = page.getByRole('button', { name: '展开问诊记录', exact: true })
      if (await expand.isVisible()) await expand.click()
      const switchBtn = page.locator('[data-consultation-pip]').getByRole('button', { name: '真人面对面', exact: true })
      if (await switchBtn.isVisible() && await switchBtn.isEnabled()) {
        await switchBtn.click()
        await page.locator('[data-consultation-pip]').getByRole('button', { name: '确认切换', exact: true }).click()
      }
      await expect(panel).toBeVisible()
    }

    // 录入一条患者面对面原话触发后台整理（进入 running）
    gateActive = true
    await panel.getByRole('textbox', { name: '输入面对面原话', exact: true }).fill('快走后胸口发闷，休息五分钟缓解。')
    await panel.getByRole('button', { name: '记录', exact: true }).click()
    await firstStartedPromise

    const toolbar = page.getByTestId('ambient-record-toolbar')
    await expect(toolbar).toBeVisible()
    await expect(toolbar).toContainText('整理开始')

    // 释放第一次尝试使其失败 -> 不刷新页面、不切换页签，工具栏自动出现失败状态与重试按钮
    releaseFirstAttempt?.()
    const retryBtn = page.getByTestId('ambient-retry-btn')
    await expect(retryBtn).toBeVisible()

    // 原地点击重试 -> 第二次返回现病史建议 -> 不刷新页面、不切换页签，待审草稿自动出现
    await retryBtn.click()
    await expect.poll(() => controlledAttempt).toBe(2)
    releaseSecondAttempt?.()
    await expect(page.locator('[data-changeset-field="clinicalNote.presentIllness"]')).toHaveAttribute('data-changeset-draft-mode', /fill|suggestion/)
  } finally {
    releaseFirstAttempt?.()
    releaseSecondAttempt?.()
    await server.close()
  }
})
