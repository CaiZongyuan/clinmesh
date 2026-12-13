import { writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'
import { expect } from 'vitest'
import { observeStaffScripts } from './staff-entry-scripts.ts'

export async function checkPatientPage(origin: string, issue: () => Promise<string>, correct: () => Promise<void>) {
  const browser = await chromium.launch()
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
      return page
    }
    const phone = await open(360)
    await phone.reload()
    await phone.getByText('首批合成说明').waitFor()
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
    const tablet = await open(820)
    await phone.getByText('请联系医院重新获取链接。').waitFor()
    await correct()
    await tablet.getByText('暂无已放行的说明').waitFor()
    await tablet.reload()
    await tablet.getByText('暂无已放行的说明').waitFor()
    expect(await tablet.getByText('首批合成说明').count()).toBe(0)
    writeFileSync(process.env.CLINMESH_TEST_PATIENT_SCRIPTS!, JSON.stringify(resources))
  } finally {
    await browser.close()
  }
}
