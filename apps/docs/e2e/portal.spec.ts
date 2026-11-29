import { createServer, type Server } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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

  // 1. Landing Page
  await page.goto(baseUrl, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /ClinMesh 交互式系统蓝图与医疗业务本体门户/ })).toBeVisible()

  // 2. Navigate to Outpatient WorkflowViewer and step through flow + reset
  await page.goto(`${baseUrl}workflows/`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /现场普通门诊全链路工作流/ })).toBeVisible()
  const nextStepBtn = page.getByRole('button', { name: /下一步/ })
  await expect(nextStepBtn).toBeVisible()
  await nextStepBtn.click()
  await page.getByRole('button', { name: /重置/ }).click()

  // 3. Navigate to ObjectExplorer and inspect Encounter + deep link reload
  await page.goto(`${baseUrl}ontology/?object=Encounter`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /业务对象浏览器/ })).toBeVisible()
  await expect(page.getByText('Encounter').first()).toBeVisible()
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.getByText('Encounter').first()).toBeVisible()

  // 4. Navigate to ActionPlayground and run deterministic contract simulation + reset
  await page.goto(`${baseUrl}ontology/actions`, { waitUntil: 'networkidle' })
  await expect(page.getByText('合同验证样例').first()).toBeVisible()
  const runBtn = page.getByRole('button', { name: /运行推演/ }).first()
  await expect(runBtn).toBeVisible()
  await runBtn.click()
  await expect(page.getByText('Before').first()).toBeVisible()
  await page.getByRole('button', { name: /重置/ }).first().click()

  // 5. Navigate to 11-Model Reference page (verify Q5 vocabulary: 业务联动 & 岗位与授权)
  await page.goto(`${baseUrl}ontology/models`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: /11 模型全景/ })).toBeVisible()
  await expect(page.getByText('业务联动').first()).toBeVisible()

  // 6. Navigate to ArchitectureExplorer and toggle planned overlay
  await page.goto(`${baseUrl}architecture/`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('button', { name: '仅当前已实现' })).toBeVisible()
  await page.getByRole('button', { name: /叠加路线图/ }).click()
  await page.getByRole('button', { name: '仅当前已实现' }).click()

  // 7. Navigate to real ComponentPreview and exercise OutpatientOrderGateGuidance + EncounterCompletionChecklist + theme toggle
  await page.goto(`${baseUrl}ui/`, { waitUntil: 'networkidle' })
  await expect(page.getByText('EncounterCompletionChecklist').first()).toBeVisible()
  await page.getByRole('button', { name: /全部七项通过/ }).click()
  await expect(page.getByText('林建国（合成样例）').first()).toBeVisible()
  await page.getByRole('button', { name: /舞台主题/ }).click()
  await page.getByRole('button', { name: /重置状态/ }).click()

  // 8. Responsive narrow viewport check on docs
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${baseUrl}docs/overview`, { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()

  expect(httpErrors, `HTTP 4xx/5xx responses: ${httpErrors.join('\n')}`).toEqual([])
  expect(externalRequests, `Unexpected external API requests: ${externalRequests.join(', ')}`).toEqual([])
  expect(pageErrors, `Uncaught page errors: ${pageErrors.join('\n')}`).toEqual([])
  expect(consoleErrors, `Console errors: ${consoleErrors.join('\n')}`).toEqual([])
})
