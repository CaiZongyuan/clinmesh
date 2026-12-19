import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import { previewChiefPhysicianAccount } from '../../server/src/modules/identity/index.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test as base } from './fixtures.ts'

type PreviewBrowserApp = Awaited<ReturnType<typeof startBrowserServer>>

const test = base.extend<{ patientRoot: string; previewApp: PreviewBrowserApp }>({
  patientRoot: async ({ browserName }, use) => {
    const dir = await mkdtemp(join(tmpdir(), `clinmesh-previsit-e2e-${browserName}-`))
    const patientRoot = join(dir, 'patient-h5')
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
      await use(patientRoot)
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousNodeEnv
      await rm(dir, { force: true, recursive: true })
    }
  },
  previewApp: async ({ webRoot, patientRoot }, use) => {
    const app = await startBrowserServer(webRoot, { patientRoot, previewMode: true, skipStartupExamVerification: true })
    try { await use(app) } finally { await app.close() }
  },
})

test.describe.configure({ timeout: 120_000 })

test('预问诊通过真实 POST 流提前显示首句，终帧到达后才允许继续作答', async ({ page, webRoot, patientRoot }) => {
  const first = '已记下您的描述。'
  const answer = first + '您从什么时候开始听不清的？'
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const app = await startBrowserServer(webRoot, {
    patientRoot,
    previsitTrialEntry: true,
    previewMode: true,
    skipStartupExamVerification: true,
    chatCompletionsProvider: {
      async completeJson(input) {
        if (input.schemaName !== 'previsit_intake_assist') throw new Error('unexpected model request')
        const content = JSON.stringify({
          action: 'ask', assistantMessage: answer, questionTool: 'ask_onset', clinicalFocus: '起病时间', keepCurrentWidgets: false,
          capturedNote: '', positiveFindings: [], deniedFindings: [], inferredDuration: '', widgets: [],
        })
        const cut = content.indexOf(first) + first.length
        input.onTextDelta?.(content.slice(0, cut))
        await hold
        input.onTextDelta?.(content.slice(cut))
        return { model: 'synthetic', content }
      },
    },
  })
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(app.origin + '/p/previsit')
    await page.getByRole('button', { name: /诊前助手/ }).click()
    await expect(page.locator('header select, footer [role="progressbar"]')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '换新码' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /先提交/ })).toBeDisabled()
    await page.getByRole('button', { name: '本人填写' }).click()
    await page.getByRole('button', { name: '耳鸣 / 听力下降' }).click()
    await expect(page.getByText(first, { exact: true })).toBeVisible()
    await expect(page.locator('.cm-stream-cursor')).toBeAttached()
    await expect(page.getByText('起病时间')).toHaveCount(0)
    const composer = page.getByRole('button', { name: '按住说话' })
    await expect(composer).toBeDisabled()
    release()
    await expect(page.getByText(answer, { exact: true })).toBeVisible()
    await expect(page.getByText('起病时间')).toHaveCount(0)
    await expect(page.locator('.cm-ai-avatar, .cm-ai-tag')).toHaveCount(0)
    await expect(page.locator('.cm-quick-reply-btn')).toHaveCount(4)
    await expect(page.getByRole('button', { name: '今天', exact: true })).toBeVisible()
    await expect(page.locator('.cm-stream-cursor')).toHaveCount(0)
    await expect(composer).toBeEnabled()
    const progress = page.locator('header').getByRole('progressbar', { name: '问诊进度' })
    await expect(progress).toHaveAttribute('aria-valuenow', '40')
    await expect(progress).toHaveCSS('height', '2px')
    await expect.poll(() => progress.evaluate(el => Math.round(100 * el.firstElementChild!.getBoundingClientRect().width / el.getBoundingClientRect().width))).toBe(40)
  } finally {
    release()
    await app.close()
  }
})

test('Preview 周明远二维码预问诊全链路：签发码 → 手机扫码问答与附件上传（无红旗熔断）→ 开始首诊 → 自动弹窗导入 7 项白名单与撤回', async ({ browser, page, previewApp }) => {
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
  const mobileErrors: string[] = []
  mobilePage.on('pageerror', error => mobileErrors.push(error.message))
  mobilePage.on('console', (message) => {
    if (message.type() === 'error') mobileErrors.push(message.text())
  })
  await mobilePage.goto(entryUrl)

  // 确认 URL 令牌已立即擦除、先展示「中山医院院内助手」双场景首页（零姓名、无底部输入框），验证「专家解答」占位后点击「诊前助手」进入预问诊
  await expect(mobilePage.getByText('中山医院院内助手', { exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(mobilePage.locator('body')).not.toContainText('周明远')
  await expect(mobilePage.locator('.cm-composer')).toHaveCount(0)
  expect(mobilePage.url()).not.toContain('#')
  await mobilePage.getByRole('button', { name: /专家解答/ }).click()
  await expect(mobilePage.getByText(/「专家解答」功能建设中，敬请期待/)).toBeVisible()
  await mobilePage.getByRole('button', { name: /诊前助手/ }).click()

  // 确认进入「中山医院诊前助手」、展示脱敏科室标签与实时候诊排队卡片，且零回显患者姓名；顶部不包含冗余「零档案回显」
  await expect(mobilePage.getByText('中山医院诊前助手', { exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(mobilePage.getByText('耳科', { exact: true })).toBeVisible()
  const queueCard = mobilePage.getByLabel('实时候诊排队卡片')
  await expect(queueCard).toContainText(/候诊中|待分诊/)
  await expect(queueCard).toContainText('我的候诊号')
  await expect(queueCard).toContainText(/\d+ 人/)
  expect(mobilePage.url()).not.toContain('#')
  await expect(mobilePage.locator('body')).not.toContainText('周明远')
  await expect(mobilePage.getByText('零档案回显')).toHaveCount(0)

  // 家属在对话中确认填写人，单独上传照片后仍可选择主诉。
  await mobilePage.getByRole('button', { name: '家属代填' }).click()
  await expect(mobilePage.getByText('患者今天最主要哪里不舒服？')).toBeVisible()
  await mobilePage.getByRole('button', { name: '添加附件' }).click()
  await expect(mobilePage.getByLabel('图片类型')).toHaveCount(0)
  await expect(mobilePage.getByText('报告和药盒请分开拍摄', { exact: true })).toBeVisible()
  const [fileChooser] = await Promise.all([
    mobilePage.waitForEvent('filechooser'),
    mobilePage.getByRole('button', { name: '从相册上传' }).click(),
  ])
  const syntheticPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  await fileChooser.setFiles({
    name: 'atorvastatin-box.png',
    mimeType: 'image/png',
    buffer: syntheticPng,
  })
  await expect(mobilePage.getByLabel('已上传外院资料与照片')).toContainText('atorvastatin-box')
  await mobilePage.getByRole('button', { name: '发送' }).click()
  await expect(mobilePage.getByText(/附件仅供接诊医生查看/)).toBeVisible({ timeout: 10_000 })

  await mobilePage.getByRole('button', { name: '胸痛 / 胸闷 / 心慌', exact: true }).click()

  // 第 1 轮：胸部不适未说明具体部位时展示正面人体模型组件，点选胸骨后 + 左臂并确认发送
  await expect(mobilePage.getByRole('button', { name: '右臂 / 右手', exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(mobilePage.getByRole('button', { name: '左臂 / 左手', exact: true })).toBeVisible()
  await mobilePage.getByRole('button', { name: '胸骨后', exact: true }).click()
  await mobilePage.getByRole('button', { name: '左臂 / 左手', exact: true }).click()
  await mobilePage.getByRole('button', { name: /选好了，发给医助/ }).click()

  // 第 2 轮：起病时长（直发）
  await expect(mobilePage.getByRole('button', { name: '1～2 周反复', exact: true })).toBeVisible({ timeout: 10_000 })
  await mobilePage.getByRole('button', { name: '1～2 周反复', exact: true }).click()

  // 第 3 轮：诱发规律与性质 + 中途插话“什么是压榨感？”保留当前选项框
  await expect(mobilePage.getByRole('button', { name: '快走 / 爬楼诱发', exact: true })).toBeVisible({ timeout: 10_000 })
  await mobilePage.getByLabel('向医助补充病情或提问').fill('什么是压榨感？')
  await mobilePage.getByRole('button', { name: '发送' }).click()
  await expect(mobilePage.getByText(/胸口像被攥紧或压着大石头/)).toBeVisible()
  await mobilePage.getByRole('button', { name: '快走 / 爬楼诱发', exact: true }).click()

  // 第 4 轮：伴随症状与专病线索（直发）
  await expect(mobilePage.getByRole('button', { name: '伴大汗 / 恶心', exact: true })).toBeVisible({ timeout: 10_000 })
  await mobilePage.getByRole('button', { name: '伴大汗 / 恶心', exact: true }).click()

  // 第 5 轮：诊前用药核对（直发）
  await expect(mobilePage.getByRole('button', { name: '规律服降压/降脂药', exact: true })).toBeVisible({ timeout: 10_000 })
  await mobilePage.getByRole('button', { name: '规律服降压/降脂药', exact: true }).click()

  // 第 6 轮：既往慢病史核对 + 中途插话“慢病有哪些”不污染病情摘要
  await expect(mobilePage.getByRole('button', { name: '高血压 / 高血脂', exact: true })).toBeVisible({ timeout: 10_000 })
  await mobilePage.getByLabel('向医助补充病情或提问').fill('慢病有哪些')
  await mobilePage.getByRole('button', { name: '发送' }).click()
  await expect(mobilePage.getByText(/常见「慢性病」主要包括高血压、糖尿病、高血脂、冠心病/)).toBeVisible()
  await expect(mobilePage.getByText('已顺手记入病情摘要')).toHaveCount(0)
  await mobilePage.getByRole('button', { name: '高血压 / 高血脂', exact: true }).click()

  // 第 7 轮：药物过敏史选择“不确定”（保留 unanswered，验证后端严禁脑补“无过敏”）
  await expect(mobilePage.getByRole('button', { name: '不确定', exact: true })).toBeVisible({ timeout: 10_000 })
  await mobilePage.getByRole('button', { name: '不确定', exact: true }).click()
  await expect(mobilePage.getByRole('alert')).toHaveCount(0)

  // 第 8 轮：完成收尾并确认提交给医生 -> 回执页无任何红旗警告框
  await expect(mobilePage.getByRole('button', { name: '确认提交给医生' })).toBeVisible({ timeout: 10_000 })
  await mobilePage.getByRole('button', { name: '确认提交给医生' }).click()

  await expect(mobilePage.getByRole('heading', { name: '已提交给接诊医生' })).toBeVisible()
  await expect(mobilePage.getByText('家属代填', { exact: true })).toBeVisible()
  await expect(mobilePage.getByRole('alert')).toHaveCount(0)
  expect(mobileErrors).toEqual([])

  // 4. 回到医生端：周明远候诊行显示中性「预问诊」徽章（无「诊前红旗」）；点击「开始首诊」自动绑定并进入接诊页
  await page.reload()
  await page.getByRole('tab', { name: /待诊/ }).click()
  await expect(page.getByText('诊前红旗')).toHaveCount(0)
  await expect(page.getByText('预问诊', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '选择病例 周明远', exact: true }).click()
  await page.getByRole('button', { name: '开始首诊' }).click()

  // 5. 接诊后识别到预问诊信息时自动弹出是否导入确认窗（无常驻一键导入按钮），确认导入后展示小结并验证白名单写入与撤回
  const importDialog = page.getByRole('dialog', { name: '发现患者诊前预问诊信息' })
  await expect(importDialog).toBeVisible()
  await expect(importDialog).toContainText('胸骨后 / 心前区、左肩 / 左臂 / 左手')
  await importDialog.getByRole('button', { name: '确认导入病历草稿' }).click()
  await expect(importDialog).toBeHidden()

  const previsitCard = page.getByRole('region', { name: '诊前预问诊小结（待核实）' })
  await expect(previsitCard).toBeVisible()
  await expect(previsitCard.getByRole('button', { name: '一键导入病历草稿' })).toHaveCount(0)
  await expect(previsitCard.getByRole('status')).toContainText('已导入病历草稿')
  await expect(previsitCard).not.toContainText('候诊自述警示线索')
  await expect(previsitCard).not.toContainText('红旗')
  await expect(previsitCard).toContainText('推荐接诊开场白')
  await expect(previsitCard).toContainText('已协同专病包')
  await expect(previsitCard).toContainText('冠心病与冠脉介入专病包')
  await expect(previsitCard).toContainText('患者上传外院资料（1 份）')
  await expect(previsitCard).toContainText('报告或药盒')
  await expect(previsitCard).toContainText('定位部位')
  await expect(previsitCard).toContainText('胸骨后 / 心前区、左肩 / 左臂 / 左手')
  await previsitCard.getByRole('button', { name: '预览' }).click()
  await expect(previsitCard.getByRole('img', { name: /atorvastatin-box/ })).toBeVisible()

  // 6. 接诊后手机端刷新旧会话已失效（只读保护与锁死）
  await mobilePage.reload()
  await expect(mobilePage.getByText('链接已失效或已过期')).toBeVisible()
  await mobileContext.close()

  // 7. 验证弹窗确认导入已写入白名单字段且带“患者诊前自述：”，未作答过敏史绝不脑补写入；再点击「撤回导入」无损恢复且不重复弹窗
  const chiefComplaintField = page.getByLabel('主诉')
  const hpiField = page.getByLabel('现病史')
  const allergyField = page.getByLabel('过敏史')

  await expect(chiefComplaintField).toHaveValue('患者诊前自述：胸骨后 / 心前区、左肩 / 左臂 / 左手 胸痛 / 胸闷 / 心慌（1 周以上）')
  expect(await hpiField.inputValue()).toContain('患者诊前自述：部位：胸骨后 / 心前区、左肩 / 左臂 / 左手')
  // 患者未勾选过敏史 -> 严禁 AI 脑补“无过敏”
  expect(await allergyField.inputValue()).not.toContain('无已知药物过敏')
  expect(await allergyField.inputValue()).not.toContain('患者诊前自述')

  await previsitCard.getByRole('button', { name: '撤回导入' }).click()
  expect(await chiefComplaintField.inputValue()).not.toContain('患者诊前自述：')
  expect(await hpiField.inputValue()).not.toContain('患者诊前自述：')
  await expect(importDialog).toHaveCount(0)
})

test('双耳耳鸣从更早细化到三周，起病方式只问一次，摘要保留用药病史与过敏', async ({ page, webRoot, patientRoot }) => {
  const app = await startBrowserServer(webRoot, {
    patientRoot, previsitTrialEntry: true, previewMode: true, skipStartupExamVerification: true,
  })
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(app.origin + '/p/previsit')
    const click = async (name: string) => page.getByRole('button', { name, exact: true }).click({ timeout: 8000 })
    await page.getByRole('button', { name: /诊前助手/ }).click()
    await click('本人填写')
    await expect(page.getByRole('button', { name: '自动朗读' })).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByRole('button', { name: '按住说话' })).toBeVisible()
    await expect(page.getByRole('button', { name: '发送', exact: true })).toHaveCount(0)
    await click('添加附件')
    await expect(page.getByRole('button', { name: '拍照' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '添加附件' })).toHaveAttribute('aria-expanded', 'false')
    await click('切换回文字输入')
    await click('耳鸣 / 听力下降')
    await click('双耳都有')
    await click('更早')
    await expect(page.getByRole('button', { name: '几周前' })).toBeVisible()
    await page.getByLabel('向医助补充病情或提问').fill('三周前')
    await click('发送')
    await click('突然出现')
    await click('跟心跳节奏一起响')
    await click('都没有')
    await click('未自行用药')
    await click('无常见慢病')
    await click('无已知过敏')
    await expect(page.getByRole('button', { name: '确认提交给医生' })).toBeVisible()
    await expect(page.getByText(/想和您核对一下/)).toHaveCount(0)
    const summary = page.getByText('已为您整理的诊前摘要').locator('../..')
    await expect(summary).toContainText('三周前')
    await expect(summary).toContainText('突然出现')
    await expect(summary).toContainText('既往慢病')
    await expect(summary).toContainText('院前用药')
    await expect(summary).toContainText('药物过敏')
    await expect(summary).not.toContainText('更早')
    await expect(summary).not.toContainText('2 ~ 3 天')
  } finally {
    await app.close()
  }
})

test('更正起病时间后仍可回答单次时长，下一轮不带旧日期', async ({ page, webRoot, patientRoot }) => {
  const questions = [
    ['ask_onset', '什么时候开始的？'],
    ['ask_duration', '每次发作持续多久？'],
    ['ask_duration', '更正已收到。每次发作持续多久？'],
    ['ask_yes_no', '休息后能缓解吗？'],
  ] as const
  let index = 0
  const app = await startBrowserServer(webRoot, {
    patientRoot, previsitTrialEntry: true, previewMode: true, skipStartupExamVerification: true,
    chatCompletionsProvider: {
      async completeJson(input) {
        const [questionTool, assistantMessage] = questions[index++]!
        const output = {
          action: 'ask', assistantMessage, questionTool, clinicalFocus: '时间', keepCurrentWidgets: false,
          capturedNote: '', widgets: [],
        }
        if (index === 3) {
          const fact = { field: '病程', quote: '上礼拜三才开始', value: '上礼拜三', polarity: 'reported', correction: true }
          const interpretation = { intent: 'correction', nextField: '单次发作时长', facts: [fact] }
          expect(input.validate?.({ ...output, interpretation: { ...interpretation, facts: [{ ...fact, value: '一年前' }] } })).toBe(false)
          expect(input.validate?.({ ...output, interpretation })).toBe(true)
          return { model: 'synthetic', content: JSON.stringify({ ...output, interpretation }) }
        }
        return { model: 'synthetic', content: JSON.stringify(output) }
      },
    },
  })
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(app.origin + '/p/previsit?profile=cardiology')
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
    await page.getByRole('button', { name: /诊前助手/ }).click()
    await click('本人填写')
    await click('胸痛 / 胸口发紧')
    await click('昨天')
    await expect(page.getByText('每次发作持续多久？', { exact: true })).toBeVisible()
    await click('切换回文字输入')
    await page.getByLabel('向医助补充病情或提问').fill('日期得往前挪，上礼拜三才开始')
    await click('发送')
    await expect(page.getByText('更正已收到。每次发作持续多久？')).toBeVisible()
    const next = page.waitForRequest(request => request.url().includes('/previsit/assist') && request.method() === 'POST')
    await click('超过5分钟')
    const data = (await next).postDataJSON()
    expect(data.duration).toBe('上礼拜三')
    expect(data.agentFindings).toContainEqual({ label: '单次发作时长', value: '超过5分钟' })
    expect(data.agentFindings).not.toContainEqual({ label: '起病时间', value: '昨天' })
    await expect(page.getByText('休息后能缓解吗？')).toBeVisible()
    await expect(page.getByText(/想和您核对一下/)).toHaveCount(0)
  } finally {
    await app.close()
  }
})
