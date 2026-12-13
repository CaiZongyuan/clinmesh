import { writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'
import { expect } from 'vitest'
import { observeStaffScripts } from './staff-entry-scripts.ts'

export async function checkPatientPage(origin: string, issue: (otherPatient?: boolean) => Promise<string>, correct: (otherPatient?: boolean) => Promise<void>) {
  const browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  })
  try {
    const context = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true,
      isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Mobile MicroMessenger/8.0' })
    const resources: string[] = []
    const open = async (width: number) => {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 740 })
      const scripts = observeStaffScripts(origin)
      page.on('request', scripts.observe)
      const path = await issue()
      try {
        await page.goto(origin + path)
      } catch {
        throw new Error('患者入口导航失败')
      }
      const birth = page.getByLabel('出生日期')
      await birth.waitFor()
      expect(page.url() === origin + '/p/results').toBe(true)
      expect(await page.getByText('首批合成说明').count()).toBe(0)
      await birth.fill('2000-01-01')
      const submit = page.getByRole('button', { name: '核对并查看' })
      expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await submit.click()
      await page.getByText('首批合成说明').waitFor()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      const stored = await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]))
      expect(stored.includes(path.slice(path.indexOf('#') + 1))).toBe(false)
      resources.push(...(await scripts.settled()).map(url => new URL(url).pathname))
      return { page, scripts }
    }
    const { page: phone } = await open(360)
    await phone.reload()
    await phone.getByText('首批合成说明').waitFor()
    const otherPath = await issue(true)
    try { await phone.goto(origin + otherPath) } catch { throw new Error('切换患者入口失败') }
    await phone.getByLabel('出生日期').fill('2000-01-01')
    await phone.getByRole('button', { name: '核对并查看' }).click()
    await phone.getByText(/核对未通过/).waitFor()
    await phone.goBack()
    await phone.locator('main:visible').waitFor()
    expect(await phone.getByText('首批合成说明').count()).toBe(0)
    expect(await phone.getByRole('button', { name: '确认已知晓本次说明' }).count()).toBe(0)
    const nextPath = await issue()
    try {
      await phone.goto(origin + nextPath)
    } catch {
      throw new Error('切换患者入口失败')
    }
    expect(await phone.evaluate(() => location.hash.length)).toBe(0)
    expect(await phone.getByText('首批合成说明').count()).toBe(0)
    const birth = phone.getByLabel('出生日期')
    await birth.fill('2000-01-01')
    await phone.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide'))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    expect(await birth.inputValue()).toBe('')
    await birth.fill('2000-01-01')
    await phone.getByRole('button', { name: '核对并查看' }).click()
    await phone.getByText('首批合成说明').waitFor()
    await phone.goBack()
    await phone.getByText('请联系医院重新获取链接。').waitFor()
    await phone.goForward()
    await phone.getByText('首批合成说明').waitFor()
    const { page: tablet, scripts } = await open(820)
    await phone.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await phone.getByText('请联系医院重新获取链接。').waitFor()
    const button = tablet.getByRole('button', { name: '确认已知晓本次说明' })
    expect(await button.count()).toBe(1)
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    let writes = 0
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    await tablet.route('**/results/confirm', async route => {
      writes++
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      await pending
      await route.abort()
    })
    await button.click()
    await tablet.getByText('正在确认…').waitFor()
    expect(await tablet.getByText('已确认知晓本次说明').count()).toBe(0)
    const busyButton = tablet.getByRole('button', { name: '正在确认…' })
    expect(await busyButton.isDisabled()).toBe(true)
    await busyButton.dispatchEvent('click')
    release()
    await tablet.getByText('已确认知晓本次说明').waitFor()
    expect(writes).toBe(1)
    resources.push(...(await scripts.settled()).map(url => new URL(url).pathname))
    await tablet.reload()
    await tablet.getByText('已确认知晓本次说明').waitFor()
    expect(await button.count()).toBe(0)
    await correct()
    await tablet.getByText('暂无已放行的说明').waitFor()
    await tablet.reload()
    await tablet.getByText('暂无已放行的说明').waitFor()
    expect(await tablet.getByText('首批合成说明').count()).toBe(0)
    try { await tablet.goto(origin + otherPath) } catch { throw new Error('第二名患者入口导航失败') }
    await tablet.getByLabel('出生日期').fill('2001-01-01')
    await tablet.getByRole('button', { name: '核对并查看' }).click()
    await tablet.getByText('另一份合成说明').waitFor()
    await tablet.unroute('**/results/confirm')
    const later = tablet.getByRole('article').filter({ hasText: '第二份合成说明' })
    const earlier = tablet.getByRole('article').filter({ hasText: '另一份合成说明' })
    expect(await button.count()).toBe(2)
    const laterButton = later.getByRole('button')
    expect(await laterButton.getAttribute('aria-label')).toContain('血常规 · 第 1 版')
    await tablet.route('**/results/confirm', route => route.abort(), { times: 1 })
    await laterButton.press('Enter')
    await tablet.getByText('未能确认，请稍后重试。').waitFor()
    expect(await laterButton.evaluate(el => el === document.activeElement)).toBe(true)
    await tablet.keyboard.press('Enter')
    await later.getByRole('status').waitFor()
    expect(await later.getByRole('status').evaluate(el => el === document.activeElement)).toBe(true)
    expect(await earlier.getByRole('button').count()).toBe(1)
    await tablet.route('**/results/confirm', async route => {
      await correct(true)
      await route.continue()
    })
    const stale = tablet.waitForResponse(response => response.url().endsWith('/results/confirm'))
    await button.click()
    expect((await stale).status()).toBe(409)
    await earlier.waitFor({ state: 'detached' })
    await later.getByRole('status').waitFor()
    expect(await earlier.count()).toBe(0)
    expect(await later.getByRole('status').count()).toBe(1)
    writeFileSync(process.env.CLINMESH_TEST_PATIENT_SCRIPTS!, JSON.stringify(resources))
  } finally {
    await browser.close()
  }
}
