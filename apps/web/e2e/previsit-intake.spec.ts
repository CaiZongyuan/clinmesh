import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { verifyPatientEntry } from '../../../scripts/verify/patient-entry.ts'
import { observeStaffScripts } from '../../../scripts/verify/staff-entry-scripts.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { commandHeaders, createRegisteredCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { test, expect } from './fixtures.ts'

test('诊前扫码与链接在手机、微信和候诊平板逐轮填写，换人隔离并核算首屏', async ({ browser, webRoot, page: staff }, info) => {
  const patientRoot = info.outputPath('patient')
  await build({ root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)), envDir: false, logLevel: 'silent',
    build: { outDir: patientRoot, emptyOutDir: true } })
  const server = await startBrowserServer(webRoot, { patientRoot, trustedOrigins: ['http://localhost'] })
  const scan = async () => {
    await staff.setViewportSize({ width: 1280, height: 900 })
    await staff.goto(server.origin + '/registration')
    await staff.getByLabel('账户邮箱').fill('registrar@demo.clinmesh.local')
    await staff.getByLabel('账户密码').fill(server.password)
    await staff.getByRole('button', { name: '登录', exact: true }).click()
    const queue = staff.getByRole('region', { name: '患者选择', exact: true })
    await queue.getByRole('tab', { name: '建档', exact: true }).click()
    for (const [label, value] of [['姓名', '扫码合成患者'], ['临时患者标识', 'SYN-PREVISIT'], ['出生年份', '1990'], ['出生月份', '01'], ['出生日', '01']] as const) {
      await queue.getByLabel(label, { exact: true }).fill(value)
    }
    await queue.getByRole('group', { name: '性别' }).getByRole('button', { name: '男', exact: true }).click()
    for (const name of ['创建临时患者', '确认挂号', '签发诊前入口']) await staff.getByRole('button', { name, exact: true }).click()
    const decoded = await staff.getByRole('img', { name: '诊前填写二维码' }).evaluate(async element => {
      const image = new Image()
      image.src = 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(element))
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 180
      const context = canvas.getContext('2d')!
      context.drawImage(image, 0, 0)
      const bits: number[] = []
      for (let right = 36; right > 8; right -= 2) {
        for (let step = 0; step < 37; step++) {
          const row = right % 4 === 0 ? 36 - step : step
          for (const column of [right, right - 1]) {
            if (row === 6 || (column >= 29 && row <= 8) || (Math.abs(row - 30) <= 2 && Math.abs(column - 30) <= 2)) continue
            const pixel = context.getImageData(18 + 4 * column, 18 + 4 * row, 1, 1).data[0]!
            bits.push(Number(pixel < 128) ^ Number((column + row) % 2 === 0))
          }
        }
      }
      const read = (count: number) => Number.parseInt(bits.splice(0, count).join(''), 2)
      if (read(4) !== 4) throw new Error('二维码编码模式无效')
      return String.fromCharCode(...Array.from({ length: read(8) }, () => read(8)))
    })
    expect(decoded === await staff.getByLabel('一次性患者链接').inputValue()).toBe(true)
    return decoded
  }
  const link = async () => {
    const { registrarCookie, registration } = await createRegisteredCase(server.runtime, server.password)
    const issued = await server.runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST', headers: commandHeaders(registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }),
    })
    return server.origin + issueEntryResponseSchema.parse(await issued.json()).entryPath
  }
  try {
    for (const width of [360, 390, 768]) {
      const context = await browser.newContext({ viewport: { width, height: 840 }, hasTouch: true,
        ...(width === 390 && { userAgent: 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Mobile MicroMessenger/8.0' }) })
      const page = await context.newPage()
      const scripts = observeStaffScripts(server.origin)
      page.on('request', scripts.observe)
      const url = width === 390 ? await scan() : await link()
      try { await page.goto(url) } catch { throw new Error('诊前入口导航失败') }
      const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
      await expect(page.getByRole('button', { name: '本人填写', exact: true })).toBeVisible()
      await click('帮家人填写')
      await expect(page.getByText('好的，帮家人填写。')).toBeVisible()
      await expect(page.locator('.who.proxy')).toContainText('帮家人填写')
      await expect(page.locator('form')).toHaveCount(1)
      expect(new URL(page.url()).hash).toBe('')
      await page.getByLabel('回复').fill('发热')
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      expect(await page.evaluate(token => JSON.stringify([history.state, sessionStorage, localStorage]).includes(token), url.split('#')[1]!)).toBe(false)
      verifyPatientEntry(patientRoot, (await scripts.settled()).map(script => new URL(script).pathname))
      if (width === 768) {
        await page.goto(await link())
        await expect(page.getByRole('button', { name: '本人填写', exact: true })).toBeVisible()
        await expect(page.getByLabel('回复')).toHaveValue('')
        await page.getByLabel('回复').fill('想请医生看看')
        await click('发送')
        await page.getByText('查看', { exact: true }).click()
        await click('交给医生')
      } else if (width === 390) {
        await page.getByLabel('回复').fill('持续胸痛')
        await click('发送')
        await expect(page.getByText('还有什么想补充给医生的？')).toBeVisible()
        await expect(page.getByRole('alert')).toHaveCount(0)
        await page.getByText('查看', { exact: true }).click()
        await click('交给医生')
      } else {
        const narrative = '最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。'
        await page.getByLabel('回复').fill(narrative)
        await click('添加资料')
        await expect(page.locator('input[capture=environment]')).toHaveCount(1)
        await click('关闭')
        await expect(page.getByLabel('回复')).toHaveValue(narrative)
        await click('发送')
        await expect(page.getByText('还有什么想补充给医生的？')).toBeVisible()
        await expect(page.locator('[data-cm-openui-node="ScaleSlider"]')).toHaveCount(0)
        for (const text of ['现在没有不舒服', '5分']) {
          await page.getByLabel('回复').fill(text)
          await click('发送')
          await expect(page.getByText(text, { exact: true })).toBeVisible()
        }
        await expect(page.getByText('5分', { exact: true })).toBeVisible()
        await expect(page.getByLabel('回复')).toBeVisible()
        await expect(page.getByRole('button', { name: '语音输入' })).toBeVisible()
        await page.getByLabel('回复').fill('补充内容')
        await page.getByText('查看', { exact: true }).click()
        await click('交给医生')
        await expect(page.getByRole('button', { name: '交给医生', exact: true })).toBeDisabled()
        await click('关闭')
        await click('添加资料')
        await click('关闭')
        await expect(page.getByLabel('回复')).toHaveValue('补充内容')
        await page.getByLabel('回复').fill('是四周，之前记错了')
        await click('发送')
        await expect(page.getByLabel('回复')).toBeEnabled()
        await page.getByText('查看', { exact: true }).click()
        const raw = page.getByRole('dialog', { name: '您提供的内容' })
        await expect(raw.getByText(narrative, { exact: true })).toBeVisible()
        await expect(raw.getByText('是四周，之前记错了', { exact: true })).toBeVisible()
        await click('交给医生')
      }
      await expect(page.getByText(/已交给医生 · \d\d:\d\d/)).toBeVisible()
      await expect(page.locator('form')).toHaveCount(0)
      await context.close()
    }
  } finally { await server.close() }
})

test('诊前入口首次兑换遇网络或服务暂故障可原位重试，失效令牌不提供重试且不落盘', async ({ browser, webRoot }, info) => {
  const patientRoot = info.outputPath('patient-retry')
  await build({ root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)), envDir: false, logLevel: 'silent',
    build: { outDir: patientRoot, emptyOutDir: true } })
  const server = await startBrowserServer(webRoot, { patientRoot, trustedOrigins: ['http://localhost'] })
  try {
    const { registrarCookie, registration } = await createRegisteredCase(server.runtime, server.password)
    const issued = await server.runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST', headers: commandHeaders(registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }),
    })
    const url = server.origin + issueEntryResponseSchema.parse(await issued.json()).entryPath
    const token = url.split('#')[1]!
    const context = await browser.newContext({ viewport: { width: 390, height: 840 }, hasTouch: true })
    const page = await context.newPage()
    try {
      let attempt = 0
      await page.route('**/api/patient-channel/exchange', async route => {
        attempt++
        if (attempt === 1) return route.abort()
        if (attempt === 2) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '服务暂不可用' } }) })
        return route.fallback()
      })
      try { await page.goto(url) } catch { throw new Error('诊前入口导航失败') }
      expect(new URL(page.url()).hash).toBe('')
      const retry = page.getByRole('button', { name: '重试兑换', exact: true })
      await expect(retry).toBeVisible()
      await expect(page.getByRole('status')).not.toContainText('链接已失效')
      expect(await page.evaluate(value => JSON.stringify([history.state, sessionStorage, localStorage]).includes(value), token)).toBe(false)

      await retry.click()
      await expect(retry).toBeVisible()
      await expect(page.getByRole('status')).not.toContainText('链接已失效')
      expect(await page.evaluate(value => JSON.stringify([history.state, sessionStorage, localStorage]).includes(value), token)).toBe(false)

      await retry.click()
      await expect(page.getByRole('button', { name: '本人填写', exact: true })).toBeVisible()
      await expect(retry).toHaveCount(0)
      expect(attempt).toBe(3)
      expect(await page.evaluate(value => JSON.stringify([history.state, sessionStorage, localStorage]).includes(value), token)).toBe(false)

      await page.reload()
      await expect(page.getByRole('button', { name: '本人填写', exact: true })).toBeVisible()

      await page.unrouteAll({ behavior: 'wait' })
      try { await page.goto(server.origin + '/p/previsit#invalid-previsit-token') } catch { throw new Error('失效诊前入口导航失败') }
      await expect(page.getByRole('status')).toContainText('入口已失效，请用最新的入口或二维码继续')
      await expect(retry).toHaveCount(0)
    } finally { await context.close() }
  } finally { await server.close() }
})
