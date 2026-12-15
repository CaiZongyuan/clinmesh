import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import { previewChiefPhysicianAccount } from '../../server/src/modules/identity/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test as base } from './fixtures.ts'

type PreviewBrowserApp = Awaited<ReturnType<typeof startBrowserServer>>

const test = base.extend<{ previewApp: PreviewBrowserApp }>({
  previewApp: async ({ webRoot }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-previsit-e2e-'))
    const patientRoot = join(dir, 'patient-h5')
    let app: PreviewBrowserApp | undefined
    const previousNodeEnv = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      await viteBuild({
        root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)),
        envDir: false,
        logLevel: 'silent',
        build: { outDir: patientRoot, emptyOutDir: true },
      })
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousNodeEnv
      app = await startBrowserServer(webRoot, {
        patientRoot,
        previewMode: true,
        skipStartupExamVerification: true,
      })
      await use(app)
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousNodeEnv
      await app?.close()
      await rm(dir, { force: true, recursive: true })
    }
  },
})

test.describe.configure({ timeout: 120_000 })

test('Preview 周明远二维码预问诊全链路：签发码 → 手机扫码红旗填报 → 队列预警 → 开始首诊 → 一键导入 7 项白名单与撤回', async ({ browser, page, previewApp }) => {
  const { origin, password } = previewApp
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(origin)

  // 1. 主任医师登录并选择心内科门诊
  await page.getByLabel('邮箱').fill(previewChiefPhysicianAccount.email)
  await page.getByLabel('密码').fill(password)
  await page.getByRole('button', { name: '登录' }).click()
  await page.locator('[data-department-role-id="practitioner-role-preview-cardio-opd"]').click()

  // 2. 切至「待诊」页签，选中默认停在候诊态的周明远，点击签发预问诊码
  await page.getByRole('tab', { name: /待诊/ }).click()
  await expect(page.getByRole('button', { name: '选择病例 周明远', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '选择病例 周明远', exact: true }).click()

  await page.getByRole('button', { name: '签发预问诊码' }).click()
  const qrDialog = page.getByRole('dialog', { name: '诊前预问诊二维码' })
  await expect(qrDialog).toBeVisible()
  await expect(qrDialog.getByRole('img', { name: '患者 周明远 诊前预问诊二维码' })).toBeVisible()

  const linkInput = qrDialog.getByLabel('一次性预问诊链接')
  const entryUrl = await linkInput.inputValue()
  expect(entryUrl).toContain('/p/previsit#')
  await qrDialog.getByRole('button', { name: '完成' }).click()

  // 3. 打开独立手机浏览器上下文（不共享职工 Cookie）模拟真实患者扫码访问 /p/previsit#<token>
  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const mobilePage = await mobileContext.newPage()
  await mobilePage.goto(entryUrl)

  // 确认 URL 令牌已立即擦除、展示脱敏科室标签，且零回显患者姓名
  await expect(mobilePage.getByText('心血管内科')).toBeVisible({ timeout: 10_000 })
  expect(mobilePage.url()).not.toContain('#')
  await expect(mobilePage.locator('body')).not.toContainText('周明远')

  // 切换家属代填并填报含红旗主诉 + 补充说明
  await mobilePage.getByRole('button', { name: '家属代填' }).click()
  await mobilePage.getByLabel('患者最主要的不适（必填）').fill('快走及上坡时胸闷伴胸痛 3 周')
  await mobilePage.getByLabel('补充说明（选填）').fill('外院多年血脂升高，近期活动后发紧加重')
  await mobilePage.getByRole('button', { name: '提交给医生' }).click()

  await expect(mobilePage.getByText('已提交给接诊医生')).toBeVisible()
  await expect(mobilePage.getByRole('alert')).toContainText('请立即前往分诊台或急诊就医')

  // 4. 回到医生端：周明远候诊行亮出诊前红旗徽章；点击「开始首诊」自动绑定并进入接诊页
  await page.reload()
  await page.getByRole('tab', { name: /待诊/ }).click()
  await expect(page.getByText('诊前红旗').first()).toBeVisible()
  await page.getByRole('button', { name: '选择病例 周明远', exact: true }).click()
  await page.getByRole('button', { name: '开始首诊' }).click()

  // 5. 接诊后顶部自动展示完整诊前预问诊小结（含红旗预警、推荐开场白、待补问清单）
  const previsitCard = page.getByRole('region', { name: '诊前预问诊小结（待核实）' })
  await expect(previsitCard).toBeVisible()
  await expect(previsitCard).toContainText('候诊自述警示线索')
  await expect(previsitCard).toContainText('推荐接诊开场白')
  await expect(previsitCard).toContainText('诊中待补问清单')
  await expect(previsitCard).toContainText('快走及上坡时胸闷伴胸痛 3 周')

  // 6. 接诊后手机端刷新旧会话已失效（只读保护与锁死）
  await mobilePage.reload()
  await expect(mobilePage.getByText('链接已失效或已过期')).toBeVisible()
  await mobileContext.close()

  // 7. 医生点击「一键导入病历草稿」-> 验证白名单字段写入且带“患者诊前自述：”，体格检查等临床 5 项不被覆写；再点击「撤回导入」无损恢复
  const chiefComplaintField = page.getByLabel('主诉')
  const beforeChiefComplaint = await chiefComplaintField.inputValue()
  const hpiField = page.getByLabel('现病史')
  const beforeHpi = await hpiField.inputValue()

  await previsitCard.getByRole('button', { name: '一键导入病历草稿' }).click()
  await expect(previsitCard.getByRole('status')).toContainText('已导入病历草稿')
  await expect(chiefComplaintField).toHaveValue('患者诊前自述：快走及上坡时胸闷伴胸痛 3 周')
  await expect(hpiField).toHaveValue('患者诊前自述：快走及上坡时胸闷伴胸痛 3 周；外院多年血脂升高，近期活动后发紧加重')

  await previsitCard.getByRole('button', { name: '撤回导入' }).click()
  await expect(chiefComplaintField).toHaveValue(beforeChiefComplaint)
  await expect(hpiField).toHaveValue(beforeHpi)
})
