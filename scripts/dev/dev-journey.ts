import { sessionContextResponseSchema, PRACTITIONER_ROLE_HEADER } from '../../packages/contracts/src/his.ts'
import { startHandoff, type Staff } from './journey-handoff.ts'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { chromium, type Browser, type Page } from '@playwright/test'
import { z } from 'zod'
import { DEFAULT_DEMO_PASSWORD, syntheticAccounts } from '../../apps/server/src/modules/identity/ports.ts'
import { healthResponseSchema } from '../../packages/contracts/src/health.ts'

export const workspaces = [
  { role: 'administrator', path: '/scenario-data' },
  { role: 'registrar', path: '/registration' },
  { role: 'triage-nurse', path: '/triage' },
  { role: 'outpatient-doctor', path: '/consultation' },
  { role: 'cashier', path: '/billing' },
  { role: 'pharmacist', path: '/pharmacy' },
  { role: 'followup-nurse', path: '/care-operations' },
] as const

class LaunchError extends Error {}

export function journeyOptions(args: string[]) {
  const manual = args.includes('--manual')
  const payment = args.includes('--payment=ambiguous') ? 'ambiguous' : args.includes('--payment=decline') ? 'decline' : 'success'
  const headless = args.includes('--headless')
  const ports = args.filter(arg => /^--port=[1-9]\d{0,4}$/.test(arg))
  const port = Number(ports[0]?.slice(7) ?? 51868)
  if ((payment !== 'success' && (manual || headless)) || ports.length > 1 || port > 65535 || (manual && headless)
    || args.some(arg => !['--manual', '--headless', '--payment=' + payment, ...ports].includes(arg))) {
    throw new LaunchError('用法 pnpm dev:journey [--port=51868] [--manual 或 --headless 或 --payment=ambiguous 或 --payment=decline]')
  }
  return { origin: `http://127.0.0.1:${port}`, manual, headless, payment } as const
}

export function checkProfile(data: unknown) {
  const profile = z.object({
    desiredProfile: z.object({ worldMode: z.literal('sandbox'), capabilityScope: z.literal('full-hospital') }),
    pendingRestart: z.literal(false), safeMode: z.literal(false), bootedModuleHostModules: z.array(z.string()),
  }).safeParse(data)
  if (!profile.success || !['outpatient', 'billing', 'pharmacy', 'clinical-proposal', 'longitudinal-care', 'case-simulation']
    .every(id => profile.data.bootedModuleHostModules.includes(id))) {
    throw new LaunchError('仅支持已启用门诊、收费、药房及随访且无需重启的全院沙盒。')
  }
}

export async function checkServer(origin: string) {
  const options = { redirect: 'error', signal: AbortSignal.timeout(5000) } as const
  const health = await fetch(origin + '/api/health', options)
  if (!health.ok || !healthResponseSchema.safeParse(await health.json()).success) throw new LaunchError('请先在本机启动 ClinMesh。')
  // Simulation routes must be present before even the demo administrator signs in.
  const sim = await fetch(origin + '/api/sim/v1/scenario-runs/current', options)
  if (sim.status !== 401 || !z.object({ error: z.object({ code: z.literal('AUTHENTICATION_REQUIRED') }) }).safeParse(await sim.json()).success) {
    throw new LaunchError('未确认本机仿真服务，已停止。')
  }
}

export async function openRole(browser: Browser, options: ReturnType<typeof journeyOptions>, job: typeof workspaces[number], passwordValue = DEFAULT_DEMO_PASSWORD): Promise<Staff> {
  const account = syntheticAccounts.find(item => item.roleCode === job.role)!
  const { origin } = options
  const context = await browser.newContext({ viewport: options.headless ? { width: 1440, height: 900 } : null, serviceWorkers: 'block' })
  await context.route('**/*', async route => {
    const request = route.request()
    if (new URL(request.url()).origin !== origin) return route.abort()
    if (request.redirectedFrom()) return route.abort()
    if (!request.isNavigationRequest() && !request.url().startsWith(origin + '/api/auth/')) return route.continue()
    const response = await route.fetch({ maxRedirects: 0 }).catch(() => null)
    if (!response) return route.abort()
    if (response.status() >= 300 && response.status() < 400) return route.abort()
    await route.fulfill({ response })
  })
  const page = await context.newPage()
  await page.goto(origin + job.path)
  await page.locator('#clinmesh-email').fill(account.email)
  const password = page.locator('#clinmesh-password')
  {
    await password.fill(passwordValue)
    const [result] = await Promise.all([
      page.waitForResponse(response => response.url() === origin + '/api/auth/sign-in/email'),
      page.getByRole('button', { name: '登录', exact: true }).click(),
    ])
    if (!result.ok()) {
      if (options.headless || !options.manual) throw new LaunchError('合成账号未能自动登录，请用可见窗口和 --manual 手动登录。')
      await password.fill('')
      console.info(`请在当前窗口登录${account.name}。`)
    }
  }
  await password.waitFor({ state: 'hidden', timeout: options.manual ? 0 : 30_000 })
  const get = async (path: string) => {
    const response = await context.request.get(origin + path, { maxRedirects: 0 })
    if (!response.ok()) throw new LaunchError('合成岗位验证失败。')
    return response.json()
  }
  const actor = sessionContextResponseSchema.extend({
    worldMode: z.literal('sandbox'),
  }).parse(await get('/api/auth/context')).actor
  if (actor.actorId !== account.actorId || actor.roleCode !== job.role || !actor.practitionerRoleId) {
    throw new LaunchError('未确认全院沙盒合成岗位，已停止。')
  }
  const roleId = actor.practitionerRoleId
  const verify = async () => {
    const pageRole = await page.evaluate(() => window.name)
    if (pageRole && pageRole !== 'clinmesh.page-practitioner-role:v1:' + roleId) throw new LaunchError('页面岗位已变化。')
    const current = sessionContextResponseSchema.parse(await get('/api/auth/context'))
    if (current.worldMode !== 'sandbox' || JSON.stringify(current.actor) !== JSON.stringify(actor)) throw new LaunchError('岗位或世代已变化。')
    if (job.role === 'administrator') checkProfile(await get('/api/assembly/v1/profile'))
  }
  await verify()
  if (page.url() !== origin + job.path) await page.goto(origin + job.path)
  await page.evaluate(name => { document.title = name + ' · ClinMesh' }, account.name)
  console.info(`${workspaces.indexOf(job) + 1}  ${account.name}  ${job.path}`)
  return { page, actor, verify, headers: { [PRACTITIONER_ROLE_HEADER]: roleId, origin } }
}

async function run() {
  const options = journeyOptions(process.argv.slice(2))
  if (!options.headless && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new LaunchError('未检测到图形桌面。请启用 WSLg 或在桌面终端运行。--headless 仅验证登录后退出。')
  }
  await checkServer(options.origin)
  const browser = await chromium.launch({
    headless: options.headless, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  })
  try {
    const staff = [await openRole(browser, options, workspaces[0])]
    const jobs = workspaces.slice(1)
    if (options.manual) {
      for (const job of jobs) staff.push(await openRole(browser, options, job))
    } else {
      staff.push(...await Promise.all(jobs.map(job => openRole(browser, options, job))))
    }
    const pages: Page[] = staff.map(item => item.page)
    if (options.headless) return
    const handoff = startHandoff(browser, staff, options.origin, page => pages.push(page), options.payment, options.manual)
    await handoff.ready
    await pages[0]!.bringToFront()
    console.info('在黄金案例页选择交接模式。可选数字切换岗位，8 为患者端。输入 m 永久转人工，q 退出。')
    const input = createInterface({ input: process.stdin })
    try {
      await new Promise<void>(resolve => {
        browser.on('disconnected', () => resolve())
        for (const page of pages) page.on('close', () => { if (pages.every(item => item.isClosed())) resolve() })
        input.on('line', line => {
          if (line.trim() === 'm') return handoff?.stop()
          if (line.trim() === 'q') return resolve()
          void pages[Number(line) - 1]?.bringToFront().catch(() => console.info('该窗口已关闭。'))
        })
      })
    } finally { input.close() }
  } finally { await browser.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error: unknown) => {
    console.error(error instanceof LaunchError ? error.message : '启动失败。请检查本机 pnpm dev 和 Playwright Chromium 是否可用。')
    process.exitCode = 1
  })
}
