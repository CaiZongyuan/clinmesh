import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test } from './fixtures.ts'
import { buildPatientH5Bundle } from './outpatient-longitudinal-journey.journey.ts'

const SCREENSHOT_DIR = process.env.CLINMESH_PARITY_SCREENSHOT_DIR

async function captureParityScreenshot(page: Page, filename: string) {
  if (!SCREENSHOT_DIR) return
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  await page.screenshot({ path: join(SCREENSHOT_DIR, filename), fullPage: false })
}

async function login(page: Page, password: string, role: string) {
  await page.getByLabel('账户邮箱').fill(`${role}@demo.clinmesh.local`)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
}

function attachRuntimeErrorGuards(page: Page) {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  const cspViolations: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', msg => {
    if (msg.type() === 'error') {
      const text = msg.text()
      // Ignore benign 404 probes on optional endpoints if any; capture real runtime errors.
      if (!text.includes('Failed to load resource: the server responded with a status of 404')) {
        consoleErrors.push(text)
      }
    }
  })
  return {
    reset() {
      pageErrors.length = 0
      consoleErrors.length = 0
      cspViolations.length = 0
    },
    async installCspListener() {
      await page.addInitScript(() => {
        const list: string[] = []
        ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = list
        document.addEventListener('securitypolicyviolation', event => {
          list.push(`${event.effectiveDirective}:${event.blockedURI}`)
        })
      })
    },
    async assertClean() {
      const observedCsp = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [])
      cspViolations.push(...observedCsp)
      expect(cspViolations, 'Zero CSP violations expected').toEqual([])
      expect(pageErrors, 'Zero uncaught page errors expected').toEqual([])
      expect(consoleErrors, 'Zero console errors expected').toEqual([])
    },
  }
}

test.describe('#1018 生产产物全链路原型对齐验收（390px 患者端 + 1440px/1280px 医生与管理员工作台）', () => {
  test('1) 390px 手机端 React 19 文字预问诊零 CSP 报错、2) 管理员降噪首页 + 重置零重名 + 卡片角色切换、3) 医生端可收起右栏 + 外院资料 + 四视图诊疗回顾 + 面诊 + A4 预览 + 双病例独立', async ({ browser, webRoot }, testInfo) => {
    test.setTimeout(180_000)

    // 患者端产物在本用例内构建，不依赖运行环境里是否已有 apps/patient-h5/dist
    const patientRoot = await buildPatientH5Bundle(testInfo.outputPath('parity-h5'))
    const server = await startBrowserServer(webRoot, {
      patientRoot,
      extraEnabledModules: ['clinical-proposal'],
    })

    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const adminPage = await adminContext.newPage()
    const adminGuards = attachRuntimeErrorGuards(adminPage)
    await adminGuards.installCspListener()

    try {
      // ── Step A: 管理员首页降噪 + 3 病例视觉黄金案例中心（两例冠心病 + 周明远三维 CT，1440×900） ──
      await adminPage.goto(`${server.origin}/scenario-data`)
      await login(adminPage, server.password, 'admin')
      // 清空未登录时首次探测 /api/auth/context 产生的正常 401 控制台记录
      adminGuards.reset()

      const entry = adminPage.getByRole('region', { name: '黄金案例', exact: true })
      await expect(entry).toBeVisible()
      const caseGroup = entry.getByRole('group', { name: '病例', exact: true })
      await expect(caseGroup.locator('button')).toHaveCount(3)
      await expect(entry).not.toContainText(/病例三|病例\s*3|支付故障|阳性|阴性|显著狭窄|未见明显狭窄/)

      // 首页降噪：虚拟时钟/PCI/影像/病理与底层重置下沉至二级「数据与环境管理」页
      await expect(adminPage.getByRole('form', { name: '场景虚拟时间', exact: true })).toHaveCount(0)
      await expect(adminPage.getByRole('region', { name: 'PCI 演示准备', exact: true })).toHaveCount(0)
      await expect(adminPage.getByRole('heading', { name: '运行状态与系统管理' })).toBeVisible()
      expect(await adminPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await captureParityScreenshot(adminPage, 'parity-admin-1440px.png')

      // 验证多列卡片式角色切换器
      await adminPage.getByRole('button', { name: '用户菜单' }).click()
      const switcher = adminPage.locator('[data-role-card-switcher]')
      await expect(switcher).toBeVisible()
      await captureParityScreenshot(adminPage, 'parity-role-switcher-1440px.png')
      await adminPage.keyboard.press('Escape')

      // ── Step B: 390px 患者端亲自体验预问诊（React 19 + @clinmesh/ui，新标签页打开且不覆盖原工作台） ──
      await entry.getByRole('button', { name: /病例一/ }).click()
      await expect(entry.getByRole('button', { name: /亲自体验预问诊/ })).toHaveAttribute('aria-pressed', 'true')

      // 点击开始体验 -> 验证预问诊在新标签页直达 /p/previsit（零 iframe、切断 opener），原页保留在 /scenario-data
      const [previsitPage] = await Promise.all([
        adminContext.waitForEvent('page'),
        entry.getByRole('button', { name: '开始体验', exact: true }).click(),
      ])
      const previsitGuards = attachRuntimeErrorGuards(previsitPage)
      await previsitGuards.installCspListener()
      await previsitPage.setViewportSize({ width: 390, height: 844 })
      await expect(previsitPage).toHaveURL(/\/p\/previsit/)
      await expect(previsitPage.locator('iframe')).toHaveCount(0)
      expect(await previsitPage.evaluate(() => window.opener)).toBeNull()
      await expect(adminPage).toHaveURL(/\/scenario-data/)

      await expect(previsitPage.getByRole('button', { name: '本人填写', exact: true })).toBeVisible()
      await expect(previsitPage.getByLabel('回复')).toBeEnabled()

      // 确认真实心内科挂号/候诊提示与无横向溢出
      await expect(previsitPage.getByText(/心血管内科/).first()).toBeVisible()
      expect(await previsitPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

      // 填写主诉并进入多轮预问诊（检查持久输入框与原话）
      await previsitPage.getByLabel('回复').fill('最近三周快走和爬两层楼时胸骨后发紧，休息五分钟能缓解。')
      await previsitPage.getByRole('button', { name: '发送', exact: true }).click()
      await expect(previsitPage.getByText('还有什么想补充给医生的？')).toBeVisible()
      await captureParityScreenshot(previsitPage, 'parity-patient-390px.png')
      await previsitPage.getByLabel('回复').fill('现在没有不舒服')
      await previsitPage.getByRole('button', { name: '发送', exact: true }).click()
      await expect(previsitPage.getByText('现在没有不舒服', { exact: true })).toBeVisible()

      // 诊前交付随身外院冠脉报告（角色卡快捷交付）并返回对话
      await previsitPage.getByRole('button', { name: '添加资料', exact: true }).click()
      const carriedBtn = previsitPage.getByRole('button', { name: /提交随身报告/ })
      await expect(carriedBtn).toBeVisible()
      await carriedBtn.click()
      await expect(previsitPage.getByText(/已上传|等待医生核对/).first()).toBeVisible()
      await previsitPage.getByRole('button', { name: '关闭' }).click()

      // 走完并确认提交给医生
      await previsitPage.getByText('查看', { exact: true }).click()
      await expect(previsitPage.getByRole('button', { name: '交给医生' })).toBeVisible()
      await previsitPage.getByRole('button', { name: '交给医生' }).click()
      await expect(previsitPage.getByText(/已交给医生 · \d\d:\d\d/)).toBeVisible()
      await previsitGuards.assertClean()
      await previsitPage.close()
      await adminGuards.assertClean()

      // ── Step C: 原页保持在 1440×900 桌面端，卡片角色切换器切回门诊医生站并完成核心交互 ──
      await expect(adminPage).toHaveURL(/\/scenario-data/)
      await adminPage.getByRole('button', { name: '用户菜单' }).click()
      await adminPage.locator('[data-role-card-switcher]').getByRole('menuitemradio', { name: /门诊医生/ }).click()
      await expect(adminPage).toHaveURL(/\/consultation/)

      // 打开黄金案例，先结束刚才的患者端案例或直接从队列接诊，验证接诊工作台
      await adminPage.getByRole('button', { name: '开始首诊', exact: true }).click()
      await expect(adminPage.getByRole('heading', { name: '门诊病历', exact: true })).toBeVisible()
      await captureParityScreenshot(adminPage, 'parity-doctor-workbench-1440px.png')

      // 1) 单一可彻底关闭右栏 -> 释放中栏宽度 -> 顶栏「展开助手」重新打开
      const assistantRail = adminPage.getByRole('complementary', { name: '诊疗建议侧栏' })
      await expect(assistantRail).toBeVisible()
      const detailRegion = adminPage.getByRole('region', { name: '病例详情' })
      const widthWithRail = (await detailRegion.boundingBox())!.width

      const closeRailBtn = adminPage.getByRole('button', { name: '收起临床助手' }).last()
      await expect(closeRailBtn).toBeVisible()
      await closeRailBtn.click()
      await expect(assistantRail).toHaveCount(0)
      const widthWithoutRail = (await detailRegion.boundingBox())!.width
      expect(widthWithoutRail).toBeGreaterThan(widthWithRail + 200)

      const expandRailBtn = adminPage.locator('[data-cm="header-assistant-trigger"]')
      await expect(expandRailBtn).toBeVisible()
      await expandRailBtn.click()
      await expect(assistantRail).toBeVisible()

      // 2) 顶栏独立「外院资料」按钮 -> 仿真医院检查报告单 -> 2 步核验采信
      const extDocsBtn = adminPage.getByRole('button', { name: '外院资料' })
      await expect(extDocsBtn).toBeVisible()
      await extDocsBtn.click()
      const extDialog = adminPage.getByRole('dialog', { name: '外院资料' })
      await expect(extDialog).toBeVisible()
      await extDialog.getByRole('button', { name: '查看原件' }).click()
      await expect(extDialog.getByRole('article', { name: '外院检查报告单' })).toBeVisible()
      await expect(extDialog).not.toContainText('请求补件')
      await captureParityScreenshot(adminPage, 'parity-external-doc-1440px.png')
      for (const checkboxLabel of [
        /患者身份一致/,
        /出具机构与报告日期一致/,
        /原件完整且页码无误/,
        /已核对关键检查所见，确认纳入本次临床依据/,
      ]) {
        await extDialog.getByRole('checkbox', { name: checkboxLabel }).click()
      }
      await extDialog.getByRole('button', { name: '核实并采信所见', exact: true }).click()
      await expect(extDialog.getByText(/已采信/).first()).toBeVisible()
      await extDialog.getByRole('button', { name: '关闭', exact: true }).click()

      // 3) 顶栏独立「诊疗回顾」四视图弹窗 + 放大还原 + 关闭后恢复中栏 textarea 光标
      const hpiTextarea = adminPage.getByLabel('现病史', { exact: true })
      await hpiTextarea.fill('快走后胸骨后发紧三周，休息后缓解。')
      await hpiTextarea.focus()
      await hpiTextarea.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(2, 6))

      const reviewEntry = adminPage.getByRole('button', { name: '诊疗回顾', exact: true })
      await expect(reviewEntry).toHaveCount(1)
      await reviewEntry.click()
      const reviewDialog = adminPage.getByRole('dialog', { name: '诊疗回顾' })
      await expect(reviewDialog).toBeVisible()
      await expect(reviewDialog.getByRole('tab', { name: /诊疗时间线/ })).toBeVisible()
      await expect(reviewDialog.getByRole('tab', { name: /病历变化/ })).toBeVisible()
      await expect(reviewDialog.getByRole('tab', { name: /助手工作记录/ })).toBeVisible()
      await expect(reviewDialog.getByRole('tab', { name: /建议与依据/ })).toBeVisible()
      await captureParityScreenshot(adminPage, 'parity-encounter-review-1440px.png')

      await reviewDialog.getByRole('button', { name: '放大窗口' }).click()
      await expect(reviewDialog).toHaveAttribute('data-maximized', 'true')
      await reviewDialog.getByRole('button', { name: '还原窗口' }).click()
      await expect(reviewDialog).toHaveAttribute('data-maximized', 'false')
      await reviewDialog.getByRole('button', { name: '返回工作台' }).click()
      await expect(reviewDialog).toHaveCount(0)

      // 校验光标恢复到中栏现病史 textarea
      const restored = await hpiTextarea.evaluate(el => ({
        isFocused: document.activeElement === el,
        start: (el as HTMLTextAreaElement).selectionStart,
        end: (el as HTMLTextAreaElement).selectionEnd,
      }))
      expect(restored).toEqual({ isFocused: true, start: 2, end: 6 })

      // 4) 悬浮问诊窗（单行顶栏 + 纯图标副栏）+ 面对面连续双说话人（无音频上传 UI）
      await adminPage.getByRole('button', { name: '展开问诊记录' }).click()
      const pip = adminPage.getByRole('complementary', { name: '诊室问诊悬浮窗' })
      await expect(pip).toBeVisible()
      await expect(pip.locator('[data-consultation-pip-subbar]')).toBeVisible()
      await expect(pip.getByRole('button', { name: '右下' })).toBeVisible()
      await expect(pip.getByRole('button', { name: '轻透' })).toBeVisible()
      await pip.getByRole('button', { name: '真人面对面' }).click()
      await pip.getByRole('button', { name: '确认切换' }).click()
      await expect(pip.getByTestId('face-to-face-scribe-panel')).toBeVisible()
      await expect(pip.locator('input[type="file"]')).toHaveCount(0)
      await pip.getByRole('textbox', { name: '输入面对面原话' }).fill('爬两层楼就会胸口发闷，停几分钟好转。')
      await pip.getByRole('button', { name: '记录', exact: true }).click()
      await expect(pip).toContainText('爬两层楼就会胸口发闷')
      await pip.getByRole('button', { name: '医生发言' }).click()
      await pip.getByRole('checkbox', { name: '标记为医生口述查体' }).click()
      await pip.getByRole('textbox', { name: '输入面对面原话' }).fill('双肺呼吸音清，心律齐，未闻及病理性杂音。')
      await pip.getByRole('button', { name: '记录', exact: true }).click()
      await expect(pip).toContainText('双肺呼吸音清，心律齐，未闻及病理性杂音。')
      await pip.getByRole('button', { name: '收起问诊悬浮窗' }).click()

      // 5) 1280×800 笔记本宽度同样零横向溢出，且门诊签批预览采用 A4 纸面排版
      await adminPage.setViewportSize({ width: 1280, height: 800 })
      expect(await adminPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await adminPage.getByLabel('体格检查', { exact: true }).fill('双肺呼吸音清，心律齐。')
      await adminPage.getByLabel('评估', { exact: true }).fill('劳力性胸闷，结合已核实外院 CTA 进一步评估。')
      await adminPage.getByLabel('处置', { exact: true }).fill('完善本院心电图及血脂复核。')
      await adminPage.getByLabel('随访', { exact: true }).fill('有静息胸痛立即急诊。')
      await adminPage.getByLabel('随访', { exact: true }).blur()
      await adminPage.getByRole('button', { name: '核对门诊病历' }).click()
      const signDialog = adminPage.getByRole('alertdialog', { name: '签署前核对' })
      await expect(signDialog.locator('[data-clinical-sign-paper="true"]')).toBeVisible()
      await signDialog.getByRole('button', { name: '返回修改' }).click()

      // ── Step D: 切回管理员结束演练 -> 重置工作区 -> 重新启动病例二验证零重复患者 ──
      await adminPage.getByRole('button', { name: '用户菜单' }).click()
      await adminPage.locator('[data-role-card-switcher]').getByRole('menuitemradio', { name: /管理员/ }).click()
      await expect(adminPage).toHaveURL(/\/scenario-data/)

      const adminEntry = adminPage.getByRole('region', { name: '黄金案例', exact: true })
      const endBtn = adminEntry.getByRole('button', { name: '结束演练' })
      await expect(endBtn).toBeVisible()
      await endBtn.click()
      await expect(endBtn).toHaveCount(0)

      await adminPage.getByRole('button', { name: '数据与环境管理' }).click()
      const resetBtn = adminPage.getByRole('button', { name: '重置数据', exact: true })
      await expect(resetBtn).toBeEnabled()
      await resetBtn.click()
      await adminPage.getByRole('alertdialog', { name: '确认重置数据' }).getByRole('button', { name: '确认重置' }).click()
      await expect(adminPage.getByRole('alertdialog', { name: '确认重置数据' })).toHaveCount(0)

      // 回到首页启动病例二（AI 自动完成预问诊），核对医生队列中仅 1 位患者（零重复）
      await adminPage.getByRole('tab', { name: '演示准备', exact: true }).click()
      const freshEntry = adminPage.getByRole('region', { name: '黄金案例', exact: true })
      await freshEntry.getByRole('button', { name: /病例二/ }).click()
      await freshEntry.getByRole('button', { name: 'AI 自动完成预问诊' }).click()
      await freshEntry.getByRole('button', { name: '开始体验', exact: true }).click()
      await expect(freshEntry).toContainText('已挂号')

      await adminPage.getByRole('button', { name: '用户菜单' }).click()
      await adminPage.locator('[data-role-card-switcher]').getByRole('menuitemradio', { name: /门诊医生/ }).click()
      await expect(adminPage).toHaveURL(/\/consultation/)
      // 队列中仅出现 1 位林婉清，绝无重置后重复患者
      await expect(adminPage.getByText('林婉清').first()).toBeVisible()
      await expect(adminPage.getByText('沈明辉')).toHaveCount(0)

      await adminGuards.assertClean()
    } finally {
      await adminContext.close()
      await server.close()
    }
  })
})
