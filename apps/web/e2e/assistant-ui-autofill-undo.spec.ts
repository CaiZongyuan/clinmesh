import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import type { ClinMeshUiAgentBridge } from '../src/shell/ui-agent-bridge.ts'
import { expect, test } from './fixtures.ts'
import { openFloatingConsultation, openWorkspaceTab } from './workspace-tabs.fixture.ts'

test('D1 浏览器端验证表单代填边界拦截、未匹配/手改跳过与真实撤销回执（零虚假成功）', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'voice'],
    syntheaProvider: new StubSyntheaProvider(),
    consultationModel: 'controlled-d1',
    patientPersonaModel: 'controlled-d1',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'patient_persona') {
          return { model: input.model, content: JSON.stringify(persona) }
        }
        if (input.schemaName === 'consultation_history_increment') {
          return { model: input.model, content: JSON.stringify({ changes: [] }) }
        }
        if (input.schemaName === 'background_draft') {
          return { model: input.model, content: JSON.stringify({ summaryZh: '初始化核对', proposals: [] }) }
        }
        if (input.schemaName === 'doctor_recommendations') {
          return {
            model: input.model,
            content: JSON.stringify({
              judgment: '待补充',
              questions: [],
              missing: [],
              candidateIds: [],
              citedGuidelineIds: [],
              keyEvidenceIds: [],
            }),
          }
        }
        return { model: input.model, content: JSON.stringify({}) }
      },
    },
  })

  try {
    await startConsultationCase(server.runtime, server.password, server.origin)
    await page.goto(`${server.origin}/settings/models`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('heading', { name: '模型与服务商（BYOK 与 Mock 模式）', exact: true })).toBeVisible()

    // Phase A1：在非单轨页面（/settings/models，无 data-agent-single-track）验证零撤销与未匹配 ref 真实回报
    await expect(page.locator('[data-agent-single-track="true"]')).toHaveCount(0)
    const zeroUndo = await page.evaluate(async () => {
      const bridge = (window as Window & { __clinmeshAgent?: ClinMeshUiAgentBridge }).__clinmeshAgent
      if (!bridge) throw new Error('Expected mounted UI bridge')
      return bridge.undoAgent()
    })
    expect(zeroUndo).toMatchObject({
      ok: true,
      undone: false,
      undoneCount: 0,
      reason: 'no-agent-edits',
    })

    const unmatchedStage = await page.evaluate(async () => {
      const bridge = (window as Window & { __clinmeshAgent?: ClinMeshUiAgentBridge }).__clinmeshAgent
      if (!bridge) throw new Error('Expected mounted UI bridge')
      const res = await bridge.stage([{ ref: '不存在的字段-D1-BROWSER', value: 'x' }])
      return { applied: res.applied, unmatchedRefs: res.unmatchedRefs, blockedBoundary: res.blockedBoundary ?? [] }
    })
    expect(unmatchedStage.applied).toEqual([])
    expect(unmatchedStage.unmatchedRefs).toEqual(['不存在的字段-D1-BROWSER'])
    expect(unmatchedStage.blockedBoundary).toEqual([])

    // Phase A2：前往 /consultation 进入接诊并打开浮窗问诊界面，验证真实输入框代填、撤销与医生手改保护
    await page.goto(`${server.origin}/consultation`)
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByText('张琴', { exact: true }).first().click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toHaveCount(0)

    const consultationPanel = await openFloatingConsultation(page)
    const composer = consultationPanel.getByRole('textbox', { name: '向患者提问', exact: true })
    await expect(composer).toBeVisible()

    const stageReal = await page.evaluate(async () => {
      const bridge = (window as Window & { __clinmeshAgent?: ClinMeshUiAgentBridge }).__clinmeshAgent
      if (!bridge) throw new Error('Expected mounted UI bridge')
      const snap = bridge.snapshot().find(c => c.label === '向患者提问')
      if (!snap) return { found: false as const, appliedCount: 0, ref: '', available: bridge.snapshot().map(c => c.label).slice(0, 20) }
      const res = await bridge.stage([{ ref: snap.ref, value: '助手暂存提问草稿-D1' }])
      return { found: true as const, appliedCount: res.applied.length, ref: snap.ref, available: [] as string[] }
    })
    expect(stageReal.found, `available labels: ${stageReal.available.join(', ')}`).toBe(true)
    expect(stageReal.appliedCount).toBeGreaterThan(0)
    await expect(composer).toHaveValue('助手暂存提问草稿-D1')

    const realUndo = await page.evaluate(async () => {
      const bridge = (window as Window & { __clinmeshAgent?: ClinMeshUiAgentBridge }).__clinmeshAgent
      if (!bridge) throw new Error('Expected mounted UI bridge')
      return bridge.undoAgent()
    })
    expect(realUndo.ok).toBe(true)
    expect(realUndo.undone).toBe(true)
    expect(realUndo.undoneCount).toBeGreaterThanOrEqual(1)
    await expect(composer).toHaveValue('')

    await composer.fill('医生手工保留提问-D1')
    const skipHuman = await page.evaluate(async () => {
      const bridge = (window as Window & { __clinmeshAgent?: ClinMeshUiAgentBridge }).__clinmeshAgent
      if (!bridge) throw new Error('Expected mounted UI bridge')
      const snap = bridge.snapshot().find(c => c.label === '向患者提问')
      if (!snap) return { found: false as const, appliedCount: 0, skippedCount: 0 }
      const res = await bridge.stage([{ ref: snap.ref, value: '助手企图覆盖' }])
      return {
        found: true as const,
        appliedCount: res.applied.length,
        skippedCount: res.skippedHumanEdited.length,
      }
    })
    expect(skipHuman.found).toBe(true)
    expect(skipHuman.appliedCount).toBe(0)
    expect(skipHuman.skippedCount).toBe(1)
    await expect(composer).toHaveValue('医生手工保留提问-D1')

    // Phase B：切换至单轨病历页签（data-agent-single-track="true"），验证单轨边界阻断与零应用
    await openWorkspaceTab(page, '病历')
    await expect(page.locator('[data-agent-single-track="true"]').first()).toBeVisible()
    const singleTrackBlocked = await page.evaluate(async () => {
      const bridge = (window as Window & { __clinmeshAgent?: ClinMeshUiAgentBridge }).__clinmeshAgent
      if (!bridge) throw new Error('Expected mounted UI bridge')
      const res = await bridge.stage([{ ref: '主诉', value: '不应通过表单代填写入主诉' }])
      return {
        appliedCount: res.applied.length,
        codes: (res.blockedBoundary ?? []).map(b => b.code),
      }
    })
    expect(singleTrackBlocked.appliedCount).toBe(0)
    expect(singleTrackBlocked.codes).toContain('FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE')
  } finally {
    await server.close()
  }
})
