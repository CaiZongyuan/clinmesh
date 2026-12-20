import { createServer, type Server } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { expect, test } from '@playwright/test'

const docsDir = fileURLToPath(new URL('..', import.meta.url))
const distDir = resolve(docsDir, '.dist')
const BASE_PATH = (process.env.DOCS_BASE ?? '/clinmesh/').replace(/\/?$/, '/')

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function startStaticDocsServer(): Promise<{ server: Server; origin: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      const rawUrl = req.url ?? '/'
      const pathname = decodeURIComponent(rawUrl.split('?')[0] ?? '/')
      if (!pathname.startsWith(BASE_PATH)) {
        res.writeHead(404)
        res.end('Not Found outside base path')
        return
      }
      const rel = pathname.slice(BASE_PATH.length)
      const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '')
      const candidates = [
        join(distDir, safeRel),
        join(distDir, safeRel, 'index.html'),
        join(distDir, `${safeRel}.html`),
      ]
      let target: string | undefined
      for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          target = candidate
          break
        }
      }
      if (target === undefined) {
        const fallback404 = join(distDir, '404.html')
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(existsSync(fallback404) ? readFileSync(fallback404) : 'Not Found')
        return
      }
      const ext = extname(target).toLowerCase()
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' })
      res.end(readFileSync(target))
    })

    server.on('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        rejectPromise(new Error('Failed to bind static docs server port'))
        return
      }
      resolvePromise({ server, origin: `http://127.0.0.1:${address.port}` })
    })
  })
}

let server: Server | undefined
let baseUrl = ''

test.beforeAll(async () => {
  const started = await startStaticDocsServer()
  server = started.server
  baseUrl = `${started.origin}${BASE_PATH}`
})

test.afterAll(async () => {
  if (server !== undefined) {
    await new Promise<void>(resolveClose => { server?.close(() => { resolveClose() }) })
  }
})

test('ClinMesh static portal end-to-end journey under /clinmesh/ base with zero backend calls', async ({ page }) => {
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const externalRequests: string[] = []
  const httpErrors: string[] = []

  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', err => {
    pageErrors.push(err.message)
  })
  page.on('response', res => {
    if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`)
  })
  page.on('request', req => {
    const url = req.url()
    if (!url.startsWith('http://127.0.0.1:') && !url.startsWith('data:') && !url.startsWith('blob:')) {
      externalRequests.push(url)
    }
  })

  // 1. Interactive Product Landing Page (desktop)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { level: 1, name: /为医疗 Agent 打造的.*虚拟公立医院/ })).toBeVisible()
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(desktopOverflow, 'Desktop Landing Page has horizontal overflow').toBe(false)

  // Hero: embedded live playable @clinmesh/web sandbox inside same-origin /sandbox/ iframe
  const sandboxFrame = page.frameLocator('iframe[title*="ClinMesh 实时交互工作台"]')
  await expect(sandboxFrame.getByText('林建国 · 胸痛评估与开单把关').first()).toBeVisible({ timeout: 15_000 })
  await expect(sandboxFrame.getByText('林建国 · NSTE-ACS 胸痛评估与开单简报').first()).toBeVisible()

  // Live interactive chat inside the embedded app: type "hi" and receive real streamed reply
  const composer = sandboxFrame.locator('textarea').first()
  await composer.fill('hi')
  await composer.press('Enter')
  await expect(sandboxFrame.getByText(/真实 ClinMesh Web 工作台/).first()).toBeVisible({ timeout: 10_000 })

  // Live interactive chat inside the embedded app: propose DAPT into draft layer (zero clinical approval card)
  await composer.fill('请为林建国提出双抗处方建议')
  await composer.press('Enter')
  await expect(sandboxFrame.getByText('已在中栏起草：处方 2 项').first()).toBeVisible({ timeout: 10_000 })
  await expect(sandboxFrame.getByTestId('assistant-approvals-stack')).toHaveCount(0)

  // Switch embedded space to real Outpatient Doctor Workbench (/consultation), verify middle-pane draft,
  // adopt -> preview "签署前核对" -> sign prescription, then switch back to /chat
  await page.locator('#try').scrollIntoViewIfNeeded()
  const consultationBtn = page.getByRole('button', { name: '门诊工作台' })
  await consultationBtn.click()
  await expect(consultationBtn).toHaveAttribute('aria-current', 'page')
  await expect(sandboxFrame.getByText('林建国（合成样例）').first()).toBeVisible({ timeout: 10_000 })
  const rxTab = sandboxFrame.getByRole('tab', { name: /处方/ })
  const queueRow = sandboxFrame.locator('[data-agent-selection="case-landing-001"]')
  await expect(rxTab.or(queueRow).first()).toBeVisible({ timeout: 10_000 })
  if (!(await rxTab.isVisible()) && (await queueRow.isVisible())) {
    await queueRow.click()
  }
  await rxTab.click()
  await expect(sandboxFrame.locator('[data-changeset-row-mode="agent-add"]')).toHaveCount(2, { timeout: 10_000 })
  await expect(sandboxFrame.locator('[data-prescription-status]')).toHaveCount(0)
  await sandboxFrame.getByTestId('changeset-section-draft-toolbar').getByRole('button', { name: '全部采纳' }).click()
  await expect(sandboxFrame.locator('[data-changeset-sign-bar="true"]').getByRole('button', { name: '核对处方（2 种药）' })).toBeVisible({ timeout: 10_000 })
  await sandboxFrame.locator('[data-changeset-sign-bar="true"]').getByRole('button', { name: '核对处方（2 种药）' }).click()
  await expect(sandboxFrame.getByRole('alertdialog').getByText('签署前核对')).toBeVisible({ timeout: 10_000 })
  await sandboxFrame.getByRole('alertdialog').getByRole('button', { name: '签发处方（2 种药）' }).click()
  await expect(sandboxFrame.locator('[data-prescription-status]')).toBeVisible({ timeout: 10_000 })
  const chatBtn = page.getByRole('button', { name: '全屏对话' })
  await chatBtn.click()
  await expect(chatBtn).toHaveAttribute('aria-current', 'page')

  // Multi-role collaboration POV (other roles' rows become read-only)
  await page.getByRole('button', { name: '李芳 · 收费员' }).click()
  await expect(page.getByLabel('只读').first()).toBeVisible()
  await page.getByRole('button', { name: '全院视角' }).click()

  // Structured clinical data (real @clinmesh/web components) + chat contrast
  await expect(page.getByText('林建国（合成样例）').first()).toBeVisible()
  await page.getByRole('radio', { name: '普通聊天回答' }).click()
  await expect(page.getByText('无法开单、无法触发门禁或产生费用')).toBeVisible()
  await page.getByRole('radio', { name: 'ClinMesh 结构化环境' }).click()

  // System model nodes + RSI workbench + evaluation epoch reset
  await page.getByRole('tab', { name: /评测/ }).click()
  await expect(page.getByText('底座已交付 · 评测演进中')).toBeVisible()
  await expect(page.getByText('底座已交付 · RSI 演进中')).toBeVisible()
  await page.getByRole('button', { name: '重置同一病例' }).click()
  await expect(page.getByText('洁净世代 #2', { exact: true })).toBeVisible()

  // Capability hub, real benchmark track switcher, synthetic scenarios & quickstart tabs
  await page.getByRole('button', { name: '5 大应用空间' }).click()
  await page.getByRole('button', { name: /全屏聊天/ }).click()
  await expect(page.getByText('全屏空间 · /chat')).toBeVisible()
  await page.getByRole('tab', { name: /前端工作台协同赛道/ }).click()
  await expect(page.getByRole('region', { name: /前端工作台协同赛道/ })).toBeVisible()
  await page.getByRole('button', { name: '下一个场景' }).click()
  await expect(page.getByText(/5 例心肾专病病例包/)).toBeVisible()
  await page.getByRole('tab', { name: '接入任务 Agent CLI' }).click()
  await expect(page.getByText('pnpm clinmesh operations list')).toBeVisible()

  // Dark mode toggle parity on Landing Page
  await page.evaluate(() => window.scrollTo(0, 0))
  const appearanceToggle = page.locator('.rp-switch-appearance').first()
  if (await appearanceToggle.isVisible()) {
    await appearanceToggle.click()
    await expect(page.locator('html')).toHaveClass(/rp-dark/)
    await appearanceToggle.click()
    await expect(page.locator('html')).not.toHaveClass(/rp-dark/)
  }

  // 2. Developer System Map Home (/docs/) — 1A
  await page.goto(`${baseUrl}docs/`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /ClinMesh 系统地图与文档入口/ })).toBeVisible()
  await page.getByRole('radio', { name: /门诊业务主干/ }).click()
  await page.getByRole('radio', { name: /架构分层地图/ }).click()
  await page.getByRole('button', { name: /打开全站文档目录树/ }).click()
  await expect(page.getByText('统一实体枢纽与反链').first()).toBeVisible()
  await page.keyboard.press('Escape')

  // 2b. Unified Entity Hub (/docs/entities) — 2B
  await page.goto(`${baseUrl}docs/entities?entity=obj%3AAGG-ENCOUNTER`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /统一实体枢纽与双向反链/ })).toBeVisible()
  await expect(page.getByText('obj:AGG-ENCOUNTER').first()).toBeVisible()

  // 2c. Four-Context Glossary Directory (/docs/glossary) — 3A
  await page.goto(`${baseUrl}docs/glossary`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /四上下文领域词典索引/ })).toBeVisible()
  await expect(page.getByText('Clinical HIS').first()).toBeVisible()
  await expect(page.getByText('Data Assets & Governance').first()).toBeVisible()

  // 2d. Roadmap Evolution Timeline (/docs/roadmap) — 12B + original ROADMAP.md anchors
  await page.goto(`${baseUrl}docs/roadmap`, { waitUntil: 'networkidle' })
  await expect(page.getByText(/Current Mainline/).first()).toBeVisible()
  await expect(page.getByText(/已实现/).first()).toBeVisible()

  // 3. Outpatient Service Blueprint (/workflows/) — 5B
  await page.goto(`${baseUrl}workflows/`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /现场普通门诊全链路服务蓝图/ })).toBeVisible()
  const nextStepBtn = page.getByRole('button', { name: /下一步/ })
  await expect(nextStepBtn).toBeVisible()
  await nextStepBtn.click()
  await page.getByRole('button', { name: /重置/ }).click()

  // 4. Business Object Lifecycle State Machine + Graph Toggle (/ontology/) — 4C
  await page.goto(`${baseUrl}ontology/?object=Encounter`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /业务对象与生命周期状态机/ })).toBeVisible()
  await expect(page.getByText('Encounter').first()).toBeVisible()
  await page.getByRole('radio', { name: /全域对象关系图/ }).click()
  await page.getByRole('radio', { name: /生命周期状态机/ }).click()
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.getByText('Encounter').first()).toBeVisible()

  // 5. Navigate to ActionPlayground and run deterministic contract simulation + reset
  await page.goto(`${baseUrl}ontology/actions`, { waitUntil: 'networkidle' })
  await expect(page.getByText('合同验证样例').first()).toBeVisible()
  const runBtn = page.getByRole('button', { name: /运行推演/ }).first()
  await expect(runBtn).toBeVisible()
  await runBtn.click()
  await expect(page.getByText('Before').first()).toBeVisible()
  await page.getByRole('button', { name: /重置/ }).first().click()

  // 6. Navigate to 11-Model Reference page (verify Q5 vocabulary: 业务联动 & 岗位与授权)
  await page.goto(`${baseUrl}ontology/models`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /11 模型全景/ })).toBeVisible()
  await expect(page.getByText('业务联动').first()).toBeVisible()

  // 7. Layered Architecture Section (/architecture/) — 7B
  await page.goto(`${baseUrl}architecture/`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('button', { name: '仅当前已实现' })).toBeVisible()
  await page.getByRole('button', { name: /叠加路线图/ }).click()
  await page.getByRole('button', { name: '仅当前已实现' }).click()

  // 7b. Command Mechanism Multi-Perspective (/architecture/mechanisms/command-pipeline) — 8C
  await page.goto(`${baseUrl}architecture/mechanisms/command-pipeline`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /受控 Command 写入链路五维拆解/ })).toBeVisible()
  await page.getByRole('tab', { name: /持久化表/ }).click()
  await expect(page.getByText('outbox_event').first()).toBeVisible()

  // 7c. Implemented ADR Timeline (/architecture/decisions/) — 9A
  await page.goto(`${baseUrl}architecture/decisions/`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /架构决策演进时间线/ })).toBeVisible()
  await expect(page.getByText(/Projection View/).first()).toBeVisible()

  // 8. Storybook Component Workbench (/ui/) — 10C
  await page.goto(`${baseUrl}ui/`, { waitUntil: 'networkidle' })
  await expect(page.getByText('EncounterCompletionChecklist').first()).toBeVisible()
  await page.getByRole('button', { name: /全部七项通过/ }).click()
  await expect(page.getByText('林建国（合成样例）').first()).toBeVisible()
  await page.getByRole('button', { name: /舞台主题/ }).click()
  await page.getByRole('button', { name: /重置状态/ }).click()

  // 8b. Agent Operations Faceted Tree Reference (/agent/operations) — 6B
  await page.goto(`${baseUrl}agent/operations`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /HIS Operation 分面树与契约参考/ })).toBeVisible()
  await expect(page.getByText(String(hisOperationCatalog.length)).first()).toBeVisible()

  // 8c. Sanitized Benchmark Waterfall Trace Analyzer (/agent/traces) — 11A
  await page.goto(`${baseUrl}agent/traces`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /Agent 评测轨迹瀑布分析/ })).toBeVisible()
  await expect(page.getByText('时间轴数据边界与脱敏说明')).toBeVisible()

  // 9. Responsive mobile 375x812 check on Landing Page (live sandbox frame + node tabs) + standalone /sandbox/
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { level: 1, name: /为医疗 Agent 打造的.*虚拟公立医院/ })).toBeVisible()
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(mobileOverflow, 'Mobile 375px Landing Page has horizontal overflow').toBe(false)
  await expect(page.getByRole('button', { name: '播放演示' })).toBeVisible()
  await page.getByRole('tab', { name: /操作反馈/ }).click()
  await expect(page.getByText('道临床责任关口')).toBeVisible()

  // Standalone full-screen /sandbox/ route check
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`${baseUrl}sandbox/?route=%2Fchat&mode=dark`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByText('林建国 · 胸痛评估与开单把关').first()).toBeVisible({ timeout: 15_000 })

  await page.goto(`${baseUrl}docs/overview`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()

  expect(httpErrors, `HTTP 4xx/5xx responses: ${httpErrors.join('\n')}`).toEqual([])
  expect(externalRequests, `Unexpected external API requests: ${externalRequests.join(', ')}`).toEqual([])
  expect(pageErrors, `Uncaught page errors: ${pageErrors.join('\n')}`).toEqual([])
  expect(consoleErrors, `Console errors: ${consoleErrors.join('\n')}`).toEqual([])
})
