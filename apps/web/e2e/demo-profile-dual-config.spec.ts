import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { build } from 'vite'
import type { DemoProfileId } from '@clinmesh/contracts/runtime-assembly'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test } from './fixtures.ts'

test.describe.configure({ timeout: 180_000 })

async function login(page: Page, password: string, email: string) {
  await page.getByLabel('账户邮箱').fill(email)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
}

async function openGoldenCaseConsultation(page: Page) {
  await page.getByRole('button', { name: '选择黄金案例' }).click()
  const entry = page.getByRole('region', { name: '黄金案例' })
  await entry.getByRole('button', { name: 'AI 自动完成预问诊' }).click()
  await entry.getByRole('button', { name: /病例二/ }).click()
  await entry.getByRole('button', { name: '开始体验' }).click()
  const startButton = page.getByRole('button', { name: '开始首诊', exact: true })
  await expect(startButton).toBeVisible()
  await startButton.click()
  await expect(startButton).toHaveCount(0)
  await expect(page.getByRole('region', { name: '当前患者' })).toBeVisible()
}

test('T04 真实入口双配置回归：首期演示配置与完整医院配置下岗位卡、命令面板、路由、门诊降噪与患者端页面严格对齐', async ({ browser, webRoot }, testInfo) => {
  const patientRoot = testInfo.outputPath('patient-h5')
  await build({
    root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)),
    envDir: false,
    logLevel: 'silent',
    build: { outDir: patientRoot, emptyOutDir: true },
  })

  const runProfileCheck = async (demoProfile: DemoProfileId) => {
    const server = await startBrowserServer(webRoot, {
      demoProfile,
      extraEnabledModules: ['clinical-proposal'],
      patientRoot,
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      const page = await context.newPage()

      // 1. 患者端 H5 路由边界（真实 HTTP 请求）
      const previsitRes = await page.request.get(`${server.origin}/p/previsit`)
      const followupRes = await page.request.get(`${server.origin}/p/followup`)
      const resultsRes = await page.request.get(`${server.origin}/p/results`)
      expect(previsitRes.status()).toBe(200)
      if (demoProfile === 'm1-outpatient') {
        expect(followupRes.status()).toBe(404)
        expect(resultsRes.status()).toBe(404)
      } else {
        expect(followupRes.status()).toBe(200)
        expect(resultsRes.status()).toBe(200)
      }

      // 2. 管理员真实登录：核对岗位切换卡中的随访护士与 4 个住院岗位
      await page.goto(`${server.origin}/scenario-data`)
      await login(page, server.password, 'admin@demo.clinmesh.local')
      await page.getByRole('button', { name: '用户菜单' }).click()
      const switcher = page.locator('[data-role-card-switcher]')
      await expect(switcher).toBeVisible()
      await expect(switcher.getByRole('menuitemradio', { name: /门诊医生/ })).toBeVisible()
      for (const closedRoleLabel of ['随访护士', '住院医生', '病区护士', '病案人员', '医保办人员']) {
        const locator = switcher.getByRole('menuitemradio', { name: new RegExp(closedRoleLabel) })
        if (demoProfile === 'm1-outpatient') {
          await expect(locator).toHaveCount(0)
        } else {
          await expect(locator.first()).toBeVisible()
        }
      }

      // 切换到挂号员岗位，核对门诊/住院模式切换开关按配置显隐
      await switcher.getByRole('menuitemradio', { name: /挂号员/ }).first().click()
      await expect(page).toHaveURL(/\/registration/)
      const modeSwitch = page.getByRole('group', { name: '门诊与住院' })
      if (demoProfile === 'm1-outpatient') {
        await expect(modeSwitch).toHaveCount(0)
      } else {
        await expect(modeSwitch).toBeVisible()
        await expect(modeSwitch.getByRole('button', { name: '住院' })).toBeVisible()
      }

      // 切换到门诊医生岗位
      await page.getByRole('button', { name: '用户菜单' }).click()
      await expect(switcher).toBeVisible()
      await switcher.getByRole('menuitemradio', { name: /门诊医生/ }).first().click()
      await expect(page).toHaveURL(/\/consultation/)

      // 3. 命令面板：核对“前往随访运营台”与“住院”关键词
      await page.getByRole('button', { name: '打开命令面板 (Ctrl+K)' }).click()
      const palette = page.getByRole('dialog', { name: '全局命令面板' })
      await expect(palette).toBeVisible()
      const careOpsItem = palette.getByText('前往随访运营台', { exact: true })
      if (demoProfile === 'm1-outpatient') {
        await expect(careOpsItem).toHaveCount(0)
      } else {
        await expect(careOpsItem).toBeVisible()
      }
      const searchInput = palette.getByRole('combobox', { name: '搜索命令、空间、主题或设置项' })
      await searchInput.fill('住院')
      if (demoProfile === 'm1-outpatient') {
        await expect(palette.getByText('无匹配命令')).toBeVisible()
      } else {
        await expect(palette.getByText('前往临床工作台')).toBeVisible()
      }
      await searchInput.fill('')
      await page.keyboard.press('Escape')
      await expect(palette).toHaveCount(0)

      // 4. 直接访问 /care-operations 路由边界
      await page.goto(`${server.origin}/care-operations`)
      if (demoProfile === 'm1-outpatient') {
        await expect(page).toHaveURL(/\/consultation/)
      } else {
        await expect(page).toHaveURL(/\/care-operations/)
        await expect(page.getByRole('heading', { level: 1, name: '随访运营台' })).toBeVisible()
        await page.goto(`${server.origin}/consultation`)
      }

      // 5. 从黄金案例进入医生站接诊：核对 T01 局部降噪开关已接到真实配置，且病理会诊按配置显隐
      await openGoldenCaseConsultation(page)
      const banner = page.getByRole('region', { name: '当前患者' })
      if (demoProfile === 'm1-outpatient') {
        await expect(banner.getByText('更多', { exact: true })).toHaveCount(0)
        await expect(banner.getByRole('button', { name: '照护计划' })).toHaveCount(0)
        await expect(banner.getByRole('button', { name: '开具住院证' })).toHaveCount(0)
        await expect(banner.getByRole('button', { name: '检查结果闭环' })).toHaveCount(0)
      } else {
        // 完整医院配置下通过“更多”菜单展开可见照护计划/开具住院证/检查结果闭环
        const moreToggle = banner.getByText('更多', { exact: true })
        await expect(moreToggle).toBeVisible()
        await moreToggle.click()
        await expect(banner.getByRole('button', { name: '照护计划' })).toBeVisible()
        await expect(banner.getByRole('button', { name: '开具住院证' })).toBeVisible()
        await expect(banner.getByRole('button', { name: '检查结果闭环' })).toBeVisible()
      }

      // 切换到检验页签，核对病理会诊页签显隐
      await page.getByRole('tablist', { name: '工作分区' }).getByRole('tab', { name: '检验', exact: true }).click()
      const invTabs = page.getByRole('tablist', { name: '检查分类' })
      await expect(invTabs).toBeVisible()
      await expect(invTabs.getByRole('tab', { name: /^检验/ })).toBeVisible()
      await expect(invTabs.getByRole('tab', { name: /^放射检查/ })).toBeVisible()
      await expect(invTabs.getByRole('tab', { name: /^功能检查/ })).toBeVisible()
      if (demoProfile === 'm1-outpatient') {
        await expect(invTabs.getByRole('tab', { name: /^病理会诊/ })).toHaveCount(0)
      } else {
        await expect(invTabs.getByRole('tab', { name: /^病理会诊/ })).toBeVisible()
      }
    } finally {
      await context.close()
      await server.close()
    }
  }

  await runProfileCheck('m1-outpatient')
  await runProfileCheck('full-hospital')
})
