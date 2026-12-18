import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { doctorCaseDetailSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
import { GuidelineCorpus } from '../../server/src/infrastructure/sqlite/guideline-corpus.ts'
import { listGuidelineTopicDefinitions, type GuidelineDocument } from '../../server/src/modules/cds/index.ts'
import { previewChiefPhysicianAccount } from '../../server/src/modules/identity/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test as base } from './fixtures.ts'
import { satisfyOutpatientOrderPrerequisitesAndRefresh } from './outpatient-order-gate.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

function buildTempGuidelineDb(databasePath: string): void {
  const bySource = new Map<string, { sha256: string; sourceId: string; title: string; version: string; pages: Map<number, Set<string>> }>()
  for (const definition of listGuidelineTopicDefinitions()) {
    for (const ref of definition.references) {
      const key = `${ref.sourceId}#${ref.version}#${ref.sha256}`
      let entry = bySource.get(key)
      if (entry === undefined) {
        entry = { pages: new Map(), sha256: ref.sha256, sourceId: ref.sourceId, title: ref.title, version: ref.version }
        bySource.set(key, entry)
      }
      const fragments = entry.pages.get(ref.page) ?? new Set<string>()
      for (const fragment of ref.fragments) fragments.add(fragment)
      entry.pages.set(ref.page, fragments)
    }
  }
  const documents: GuidelineDocument[] = [...bySource.values()].map(entry => ({
    passages: [...entry.pages.entries()].sort(([a], [b]) => a - b).map(([page, fragments]) => ({
      locator: `PDF 物理第 ${page} 页`,
      text: [`Synthetic verified guideline passage for ${entry.sourceId} page ${page}.`, ...fragments].join('\n'),
    })),
    source: {
      distribution: {
        packageId: 'preview-e2e-guidelines',
        releaseId: 'preview-e2e-v1',
        textStatus: 'verified',
        verificationRecord: `verification/${entry.sourceId}.json`,
      },
      documentType: 'guideline',
      format: 'pdf',
      id: entry.sourceId,
      license: { id: 'CC0-1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/', usage: 'open' },
      publisher: 'ClinMesh E2E 指南核对库',
      scope: '仅用于 Preview 浏览器端到端验证。',
      sha256: entry.sha256,
      status: 'active',
      title: entry.title,
      topics: [{ diagnosisQueries: ['2型糖尿病'], terms: ['糖尿病', '冠心病', '胸痛'] }],
      url: `https://example.test/guidelines/${entry.sourceId}`,
      version: entry.version,
    },
  }))
  const corpus = new GuidelineCorpus({ databasePath })
  try {
    corpus.importDocuments(documents)
  } finally {
    corpus.close()
  }
}

type PreviewBrowserApp = Awaited<ReturnType<typeof startBrowserServer>>

const test = base.extend<{ previewApp: PreviewBrowserApp }>({
  previewApp: async ({ webRoot }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-preview-e2e-'))
    const guidelineDatabasePath = join(dir, 'guidelines.sqlite')
    buildTempGuidelineDb(guidelineDatabasePath)
    let app: PreviewBrowserApp | undefined
    try {
      app = await startBrowserServer(webRoot, {
        guidelineDatabasePath,
        previewMode: true,
      })
      await use(app)
    } finally {
      await app?.close()
      await rm(dir, { force: true, recursive: true })
    }
  },
})

test.describe.configure({ timeout: 180_000 })

test('Preview FH：已开检验退出待开清单，外院 LDL-C 仍可核实', async ({ page, previewApp }) => {
  const { origin, password } = previewApp
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(origin)
  await page.getByLabel('邮箱').fill(previewChiefPhysicianAccount.email)
  await page.getByLabel('密码').fill(password)
  await page.getByRole('button', { name: '登录' }).click()
  await page.locator('[data-department-role-id="practitioner-role-preview-cardio-opd"]').click()
  await expect(page.getByRole('button', { name: '选择病例 周明远', exact: true })).toBeVisible()
  const response = await page.request.get(`${origin}/api/his/v1/doctor/queue`)
  expect(response.ok()).toBe(true)
  const visit = doctorQueueSchema.parse(await response.json()).items.find(item => item.patient.name === '周明远')!
  await satisfyOutpatientOrderPrerequisitesAndRefresh(page, origin, visit.caseId)
  await openWorkspaceTab(page, '检验检查')

  const pending = page.getByRole('region', { name: '待开具检验', exact: true })
  const tsh = pending.getByRole('group', { name: /TSH/ })
  const ldl = pending.getByRole('group', { name: /LDL-C 复核/ })
  await expect(tsh).toHaveCount(0)
  await expect(ldl).toHaveCount(0)
  const suggestions = page.getByRole('region', { name: '专病提示', exact: true })
  await suggestions.getByRole('group', { name: /TSH/ }).getByRole('button', { name: '加入待开具' }).click()
  await suggestions.getByRole('group', { name: /LDL-C 复核/ }).getByRole('button', { name: '加入待开具' }).click()
  await expect(tsh.getByRole('checkbox')).toBeChecked()
  await expect(ldl.getByRole('checkbox')).toBeChecked()
  const confirmed = page.waitForResponse(result => new URL(result.url()).pathname.endsWith('/recommendations/laboratory/actions/confirm') && result.request().method() === 'POST')
  await pending.getByRole('button', { name: /^开具选中项目/ }).click()
  const receipt = await confirmed
  expect(receipt.ok(), await receipt.text()).toBe(true)
  const saved = await page.request.get(`${origin}/api/his/v1/doctor/cases/${visit.caseId}`)
  expect(saved.ok()).toBe(true)
  const requests = doctorCaseDetailSchema.parse(await saved.json()).laboratoryRequests?.requests ?? []
  expect(requests.map(request => request.laboratoryService?.referenceConcept.display)).toEqual(expect.arrayContaining([
    expect.stringContaining('促甲状腺激素'), expect.stringContaining('低密度脂蛋白胆固醇'),
  ]))
  await expect(tsh).toHaveCount(0)
  await expect(ldl).toHaveCount(0)

  const reopened = await page.context().newPage()
  await reopened.goto(`${origin}/consultation`)
  await reopened.getByRole('button', { name: '选择病例 周明远', exact: true }).click()
  await openWorkspaceTab(reopened, '检验检查')
  const reopenedPending = reopened.getByRole('region', { name: '待开具检验', exact: true })
  await expect(reopened.getByRole('region', { name: '外院记录核实' }).getByRole('button', { name: '核实外院结果' })).toHaveCount(2)
  await expect(reopenedPending.getByRole('group', { name: /TSH|LDL-C 复核/ })).toHaveCount(0)
  await expect(reopened.getByRole('region', { name: '专病提示' }).getByRole('group', { name: /TSH|LDL-C 复核/ })).toHaveCount(0)
  await reopened.close()
})

test('Preview 全链路：登录后选科、门诊科室隔离、专病伴随助手双向同步、治理后台与一键重置', async ({ page, previewApp }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(previewApp.origin)

  // 1. 登录 Preview 多科室主任医师账号
  await page.getByLabel('邮箱').fill(previewChiefPhysicianAccount.email)
  await page.getByLabel('密码').fill(previewApp.password)
  await page.getByRole('button', { name: '登录' }).click()

  // 2. 验证 Screen 0 登录后科室选择页（无“合成/仿真”测试文案泄露，无横向溢出）
  const portal = page.locator('[data-clinmesh-department-portal]')
  await expect(portal).toBeVisible()
  await expect(portal.getByText('安康市中心医院 · ClinMesh')).toBeVisible()
  await expect(portal.getByText('Preview', { exact: true })).toBeVisible()
  await expect(portal.getByText('选择本次登录科室')).toBeVisible()
  await expect(portal.getByRole('button', { name: '进入专病管理后台' })).toBeVisible()
  // 验证实时科室候诊/在院人数摘要
  await expect(portal.locator('[data-department-role-id="practitioner-role-preview-cardio-opd"]')).toContainText('候诊 2 人')
  await expect(portal.locator('[data-department-role-id="practitioner-role-preview-endo-opd"]')).toContainText('候诊 1 人')
  await expect(portal.locator('[data-department-role-id="practitioner-role-preview-cardio-ward"]')).toContainText('在院 3 床')
  const portalText = await portal.innerText()
  expect(portalText).not.toContain('合成')
  expect(portalText).not.toContain('仿真')
  const portalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  expect(portalOverflow).toBe(false)

  // 2b. 未选科直接从选科页进入专病管理 -> 顶栏提示“选择科室” -> 点击左侧栏「工作台」弹出选科页（绝不落入 /scenario-data）
  await portal.getByRole('button', { name: '进入专病管理后台' }).click()
  await expect(page.getByTestId('disease-governance-page')).toBeVisible()
  await expect(page.locator('[data-cm="header-department-switcher"]')).toContainText('选择科室')
  await page.locator('[data-cm="app-rail"] [data-space="clinical"]').click()
  await expect(portal).toBeVisible()

  // 3. 进入心血管内科门诊 -> 队列仅含心内患者（陈志远、周明远），不含内分泌科王淑芬
  await page.locator('[data-department-role-id="practitioner-role-preview-cardio-opd"]').click()
  const deptSwitcher = page.locator('[data-cm="header-department-switcher"]')
  await expect(deptSwitcher).toBeVisible()
  await expect(deptSwitcher).toContainText('心血管内科')
  await expect(page.getByRole('button', { name: '选择病例 陈志远', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '选择病例 周明远', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '选择病例 王淑芬', exact: true })).toHaveCount(0)

  // 4. 选中陈志远 -> 展开右侧临床助手 -> 初始无启用专病包不展示指南原文按钮；折叠与展开专病感知区；切换周明远 -> 自动命中早筛专病包
  await page.getByRole('button', { name: '选择病例 陈志远', exact: true }).click()
  await page.getByRole('button', { name: '展开临床助手' }).click()

  const specialtyDock = page.getByTestId('assistant-specialty-dock')
  await expect(specialtyDock).toBeVisible()
  const guideBtn = page.getByTestId('assistant-specialty-guide-btn')
  const assistantGuideDrawer = page.getByTestId('assistant-guideline-drawer')
  await expect(page.getByTestId('assistant-specialty-empty-pill')).toBeVisible()
  await expect(guideBtn).toHaveCount(0)

  // 折叠与展开专病感知区
  await page.getByTestId('assistant-specialty-dock-toggle').click()
  await expect(page.getByTestId('assistant-specialty-facts')).toBeHidden()
  await page.getByTestId('assistant-specialty-dock-toggle').click()
  await expect(page.getByTestId('assistant-specialty-facts')).toBeVisible()

  // 4b. 在 Preview 模式下为陈志远开具住院证 -> 绿色通道自动完成入院登记并分配心内一病区床位
  await page.getByRole('button', { name: '开具住院证' }).click()
  const referralDialog = page.getByRole('dialog', { name: '开具住院证' })
  await expect(referralDialog).toContainText('演示绿色通道自动完成入院登记与病区分配')
  await expect(referralDialog).toContainText('心内一病区')
  await referralDialog.getByLabel('住院原因').fill('急性非ST段抬高型心肌梗死高危胸痛，收入心内一病区监护评估')
  await referralDialog.getByRole('button', { name: '确认开具住院证' }).click()
  await expect(referralDialog).toBeHidden()
  await expect(page.getByRole('status', { name: '住院证交接' })).toContainText('绿色通道已自动完成入院登记并分配病区床位')
  await expect(page.getByRole('status', { name: '住院证交接' })).toContainText('心内一病区')

  // 选中周明远 -> 自动命中 FH 早筛识别包，右侧助手出现专病徽章与动态快捷协助
  await page.getByRole('button', { name: '选择病例 周明远', exact: true }).click()
  await expect(specialtyDock.locator('[data-testid^="assistant-specialty-pill-"]').first()).toBeVisible()
  await expect(specialtyDock).toContainText('早筛')

  // 5. 顶栏换科室 -> 内分泌科门诊 -> 仅见王淑芬；验证中部专病包弹层与右侧专病助手双向缓存同步及指南原文
  await deptSwitcher.click()
  await expect(portal).toBeVisible()
  await page.locator('[data-department-role-id="practitioner-role-preview-endo-opd"]').click()
  await expect(deptSwitcher).toContainText('内分泌科')
  await expect(page.getByRole('button', { name: '选择病例 王淑芬', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '选择病例 陈志远', exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: '选择病例 王淑芬', exact: true }).click()
  const activePackButton = page.getByRole('button', { name: /^专病包 [1-9]\d*$/ })
  await expect(activePackButton).toBeVisible()
  await expect(specialtyDock.locator('[data-testid^="assistant-specialty-pill-"]').first()).toBeVisible()

  // 在中部 DiseasePackPopover 关闭专病包 -> 右侧助手专病区实时同步为“无启用专病” -> 恢复自动实时恢复
  await activePackButton.click()
  const packDialog = page.getByRole('dialog', { name: '专病包' })
  await expect(packDialog).toBeVisible()
  await packDialog.getByRole('button', { name: '关闭', exact: true }).first().click()
  await packDialog.getByRole('button', { name: '确认关闭' }).click()
  await page.keyboard.press('Escape')
  await expect(packDialog).toBeHidden()
  await expect(page.getByTestId('assistant-specialty-empty-pill')).toBeVisible()
  await expect(guideBtn).toHaveCount(0)

  await page.getByRole('button', { name: /^专病包 0$/ }).click()
  await expect(packDialog).toBeVisible()
  await packDialog.getByRole('button', { name: '恢复自动' }).first().click()
  await page.keyboard.press('Escape')
  await expect(packDialog).toBeHidden()
  await expect(specialtyDock.locator('[data-testid^="assistant-specialty-pill-"]').first()).toBeVisible()

  await expect(guideBtn).toBeVisible()
  await guideBtn.click()
  await expect(assistantGuideDrawer).toBeVisible()
  await expect(assistantGuideDrawer.getByTestId('assistant-guideline-passages')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(assistantGuideDrawer).toBeHidden()

  // 6. 顶栏换科室 -> 心内一病区 -> 验证病区床位全景监护板（多视图切换/搜索）、右侧分层查房队列、多轨遥测/标准三测单与床旁双页签智能建议
  await deptSwitcher.click()
  await expect(portal).toBeVisible()
  await expect(portal.locator('[data-department-role-id="practitioner-role-preview-cardio-ward"]')).toContainText('在院 4 床')
  await page.locator('[data-department-role-id="practitioner-role-preview-cardio-ward"]').click()
  await expect(deptSwitcher).toContainText('心内一病区')
  await expect(page.getByTestId('inpatient-ward-board')).toBeVisible()
  await expect(page.getByTestId('inpatient-ward-ai-radar')).toHaveCount(0)
  await expect(page.getByTestId('ward-board-view-toggle')).toBeVisible()
  await page.getByTestId('assistant-tab-suggestions').click()
  const wardSuggestions = page.getByTestId('inpatient-suggestions-list')
  await expect(wardSuggestions).toBeVisible()
  await expect(wardSuggestions).toContainText('2床 赵德明')
  await expect(wardSuggestions).toContainText('1床 周秀兰')
  const wardListText = await wardSuggestions.innerText()
  expect(wardListText.indexOf('2床 赵德明')).toBeLessThan(wardListText.indexOf('1床 周秀兰'))
  const stableToggle = page.getByTestId('ward-stable-beds-toggle')
  await expect(stableToggle).toBeVisible()
  await stableToggle.click()
  await expect(wardSuggestions).toContainText('3床 林建国')
  await expect(page.getByRole('button', { name: /周秀兰/ }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: /赵德明/ }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: /林建国/ }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: /陈志远/ }).first()).toBeVisible()
  await page.getByRole('button', { name: /周秀兰/ }).first().click()
  await expect(page.getByTestId('inpatient-clinical-phase-ribbon')).toHaveCount(0)
  await expect(page.locator('.clinmesh-inpatient-turn')).toHaveCount(0)
  await expect(page.getByTestId('workspace-tab-group-divider').first()).toBeVisible()
  await expect(page.getByTestId('mews-breakdown-grid')).toBeVisible()
  await expect(page.getByTestId('inpatient-monitoring-swimlane')).toContainText('冠状动脉造影')
  await page.getByRole('button', { name: '标准三测单' }).click()
  await expect(page.getByTestId('inpatient-three-test-sheet')).toBeVisible()
  await page.getByRole('button', { name: '多轨趋势图' }).click()
  await expect(specialtyDock.locator('[data-testid^="assistant-specialty-pill-"]').first()).toBeVisible()
  await page.getByTestId('assistant-tab-suggestions').click()
  await expect(page.getByTestId('inpatient-suggestions-pane')).toBeVisible()
  await expect(page.getByTestId('inpatient-safety-redlines')).toContainText('β 受体阻滞剂')

  // 7. 左侧导航轨进入《专病管理与上线准入》3 Tab 闭环（主任医师保持心内一病区临床身份，不切管理员角色）
  await page.locator('[data-cm="rail-disease-governance"]').click()
  const govPage = page.getByTestId('disease-governance-page')
  await expect(govPage).toBeVisible()
  await expect(deptSwitcher).toContainText('心内一病区')
  await expect(govPage.getByTestId('gov-pack-cards')).toBeVisible()

  // Tab 1: 三层合并安全底线（调严通过 vs 放松阻断）
  await page.getByTestId('gov-overlay-tighten-btn').click()
  await expect(page.getByTestId('gov-overlay-result')).toContainText('允许应用')
  await page.getByTestId('gov-overlay-relax-btn').click()
  await expect(page.getByTestId('gov-overlay-result')).toContainText('安全红线硬拦截')

  // Tab 2: 上线准入考试（正常通过 vs 注入失效指南阻断；首次运行会校验 10 例冻结金标基线并缓存，放宽等待）
  await page.getByTestId('gov-tab-exam').click()
  await page.getByTestId('gov-run-exam-btn').click()
  await expect(page.getByTestId('gov-exam-result')).toContainText('全部通过，允许院内启用', { timeout: 60_000 })
  await page.getByTestId('gov-exam-inject-fault').click()
  await page.getByTestId('gov-run-exam-btn').click()
  await expect(page.getByTestId('gov-exam-result')).toContainText('考试未通过，已禁止上线', { timeout: 30_000 })

  // Tab 3: 锁定指南库可逆模拟撤回与恢复 + 脱敏操作留痕
  await page.getByTestId('gov-tab-audit').click()
  const firstGuideRow = page.locator('[data-testid^="gov-guideline-row-"]').first()
  await expect(firstGuideRow).toBeVisible()
  await firstGuideRow.locator('[data-testid^="gov-guideline-inspect-"]').click()
  const govDrawer = page.getByTestId('gov-guideline-drawer')
  await expect(govDrawer).toBeVisible()
  await expect(govDrawer).toContainText('Synthetic verified guideline passage')
  await page.keyboard.press('Escape')
  await expect(govDrawer).toBeHidden()

  const retractBtn = firstGuideRow.locator('[data-testid^="gov-guideline-retract-"]')
  await retractBtn.click()
  await expect(firstGuideRow).toContainText('已模拟撤回')
  await retractBtn.click()
  await expect(firstGuideRow).toContainText('生效中')

  const auditCard = page.getByTestId('gov-audit-card')
  await expect(auditCard.locator('[data-audit-operation="admin.governance.overlay-dry-run"]').first()).toBeVisible()
  await expect(auditCard.locator('[data-audit-operation="admin.governance.guideline.simulate-retract"]').first()).toBeVisible()

  // 确认治理页在 1440x900 视口内无横向溢出且滚动容器可向下滚动
  const govLayoutHealth = await page.evaluate(() => {
    const pageEl = document.querySelector('[data-testid="disease-governance-page"]')
    const scroller = pageEl?.parentElement
    const overflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth
    const canScrollIfTall = scroller
      ? (scroller.scrollHeight <= scroller.clientHeight || getComputedStyle(scroller).overflowY === 'auto' || getComputedStyle(scroller).overflowY === 'scroll')
      : false
    return { overflowX, canScrollIfTall }
  })
  expect(govLayoutHealth).toEqual({ overflowX: false, canScrollIfTall: true })

  // 7b. 左侧导航轨切回「工作台」直接回到心内一病区住院工作台（绝不落入旧管理员 /scenario-data），再切回专病管理
  await page.locator('[data-cm="app-rail"] [data-space="clinical"]').click()
  await expect(page).toHaveURL(/\/inpatient$/)
  await expect(deptSwitcher).toContainText('心内一病区')
  await expect(page.getByRole('button', { name: /周秀兰/ }).first()).toBeVisible()
  await page.locator('[data-cm="rail-disease-governance"]').click()
  await expect(govPage).toBeVisible()
  await expect(deptSwitcher).toContainText('心内一病区')

  // 8. 进入选科门户点击右上角「重置演示」-> 确认弹窗 -> 提示完成并恢复初始 4 剧本
  await deptSwitcher.click()
  await expect(portal).toBeVisible()
  await page.getByTestId('portal-reset-preview-demo').click()
  await page.getByTestId('confirm-reset-preview-demo').click()
  await expect(page.getByText('演示环境已重置')).toBeVisible({ timeout: 30_000 })

  await expect(portal.locator('[data-department-role-id="practitioner-role-preview-cardio-ward"]')).toContainText('在院 3 床')
  await page.locator('[data-department-role-id="practitioner-role-preview-cardio-opd"]').click()
  await expect(page.getByRole('button', { name: '选择病例 陈志远', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '选择病例 周明远', exact: true })).toBeVisible()
})
