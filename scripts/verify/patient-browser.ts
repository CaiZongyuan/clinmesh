import { writeFileSync } from 'node:fs'
import { chromium, type Page } from '@playwright/test'
import { expect } from 'vitest'
import { documentReceiptSchema, patientDocumentsSchema, patientSessionSchema } from '../../packages/contracts/src/patient-channel.ts'
import { observeStaffScripts } from './staff-entry-scripts.ts'
import { syntheticGuidelinePdf } from '../../apps/server/tests/fixtures/synthetic-guideline-pdf.ts'

const launchOptions = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : undefined

async function checkSupplement(page: Page, origin: string, original: { documentId: string; version: number }) {
  const endpoint = origin + '/api/patient-channel'
  const listing = () => page.waitForResponse(res => res.url() === endpoint + '/documents' && res.request().method() === 'GET')
  const initial = listing()
  await page.getByRole('button', { name: '添加资料' }).click()
  expect(patientDocumentsSchema.parse(await (await initial).json())).toMatchObject({ canVerify: true, verified: false, documents: [] })
  const dialog = page.getByRole('dialog')
  await dialog.getByText('复诊核对与补件（可选）').click()
  const birth = dialog.getByLabel('出生日期')
  await birth.fill('1990-05-10')
  const verification = page.waitForResponse(res => res.url() === endpoint + '/verify')
  const verifiedList = listing()
  await dialog.getByRole('button', { name: '核对本人信息' }).click()
  const verified = await verification
  expect(await verified.request().headerValue('x-patient-page')).toBeTruthy()
  expect(patientSessionSchema.parse(await verified.json()).verified).toBe(true)
  const documents = patientDocumentsSchema.parse(await (await verifiedList).json())
  expect(documents.verified).toBe(true)
  expect(documents.documents).toContainEqual(expect.objectContaining(original))
  const target = dialog.getByRole('article').filter({ hasText: original.documentId.slice(0, 8) })
  await target.getByRole('button', { name: '补交完整报告' }).click()
  await dialog.getByLabel('选择图片或 PDF').setInputFiles({
    name: 'supplement.pdf', mimeType: 'application/pdf', buffer: Buffer.from(syntheticGuidelinePdf([['Synthetic']])),
  })
  const uploaded = page.waitForResponse(res => res.url() === endpoint + '/documents' && res.request().method() === 'POST')
  const refreshed = listing()
  await dialog.getByRole('button', { name: '提交补件' }).click()
  const upload = await uploaded
  expect(upload.status()).toBe(200)
  expect(await upload.request().headerValue('x-supplements')).toBe(original.documentId)
  expect(await upload.request().headerValue('x-document-version')).toBe(String(original.version))
  const receipt = documentReceiptSchema.parse(await upload.json())
  expect(patientDocumentsSchema.parse(await (await refreshed).json()).documents[0]).toMatchObject({
    ...receipt, version: 1, supplements: original.documentId,
  })
  await dialog.getByText('已上传，等待医生核对。').waitFor()
  await dialog.getByRole('article').filter({ hasText: receipt.documentId.slice(0, 8) }).waitFor()
}

export async function checkPrevisitPage(origin: string, issue: () => Promise<string>, expire: () => void) {
  const browser = await chromium.launch(launchOptions)
  const paths = new Set<string>()
  try {
    for (const width of [360, 768]) {
      const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true,
        userAgent: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Mobile MicroMessenger/8.0' })
      const scripts = observeStaffScripts(origin)
      page.on('request', scripts.observe)
      const path = await issue()
      const entry = await page.goto(origin + path).catch(() => null)
      if (!entry?.ok()) throw new Error('诊前导航失败')
      expect(entry.headers()).toMatchObject({
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': expect.stringContaining("frame-ancestors 'none'"),
      })
      const add = page.getByRole('button', { name: '添加资料' })
      await add.click()
      const picker = page.getByLabel('相册', { exact: true })
      await picker.waitFor({ state: 'attached' })
      expect(page.url() === origin + '/p/previsit').toBe(true)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      const uploaded = page.waitForResponse(res => res.url() === origin + '/api/patient-channel/documents' && res.request().method() === 'POST')
      await picker.evaluate(async element => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 8
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
        if (!blob || !(element instanceof HTMLInputElement)) throw new Error('合成文件生成失败')
        const files = new DataTransfer()
        files.items.add(new File([blob], 'synthetic.png', { type: 'image/png' }))
        element.files = files.files
        element.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const response = await uploaded
      expect(response.status()).toBe(200)
      const original = documentReceiptSchema.parse(await response.json())
      expect(original.version).toBe(1)
      const receipt = page.locator('button.doc, section.cm-mat-card')
        .filter({ hasText: /synthetic\.png · 1 页/ })
        .filter({ hasText: '待医生核对' })
      await receipt.waitFor()
      await page.reload()
      await add.waitFor()
      expect(await receipt.count()).toBe(0)
      if (width === 768) {
        await checkSupplement(page, origin, original)
        expire()
        await page.reload()
        await page.getByRole('heading', { name: '本次就诊已结束' }).waitFor()
        expect(await add.count()).toBe(0)
        expect(await picker.count()).toBe(0)
      }
      for (const url of await scripts.settled()) paths.add(new URL(url).pathname)
      await page.close()
    }
    writeFileSync(process.env.CLINMESH_TEST_PATIENT_SCRIPTS!, JSON.stringify([...paths]))
  } finally { await browser.close() }
}

export async function checkPatientPage(origin: string, issue: (otherPatient?: boolean) => Promise<string>, correct: (otherPatient?: boolean) => Promise<void>) {
  const browser = await chromium.launch(launchOptions)
  try {
    const context = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true,
      isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Mobile MicroMessenger/8.0' })
    await context.clock.install()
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
    // 推进一轮结果页的自动轮询，仍由页面发起真实请求并渲染更正后的结果。
    await tablet.clock.fastForward(2000)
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
