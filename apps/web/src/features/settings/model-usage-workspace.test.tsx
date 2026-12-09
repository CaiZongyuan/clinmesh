// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { modelUsageControlUpdateSchema, modelUsageRetentionUpdateSchema } from '@clinmesh/contracts/model-usage'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelUsageWorkspace } from './model-usage-workspace.tsx'
import { usageAttempt, usageControl, usageOverview, usagePricing, usageSession } from './model-usage.test-fixture.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function setup(total = 1, mode: 'normal' | 'empty' | 'error' | 'deny-detail' | 'conflict' | 'known-usage' | 'known-consumption' | 'compacted' = 'normal', administrator = false) {
  const requests: URL[] = []
  const writes: RequestInit[] = []
  let control = structuredClone(usageControl)
  let retention = { days: 90 as number | null, version: 1, compactedRequests: mode === 'compacted' ? 3 : 0,
    lastCompactedAt: mode === 'compacted' ? '2026-10-21T01:00:00.000Z' : null }
  let attempt = structuredClone(usageAttempt)
  if (mode === 'known-usage') attempt.usage.totalTokens = 150
  if (mode === 'known-consumption') {
    attempt.dispatch = 'unknown'
    attempt.usage.totalTokens = 150
    attempt.cost = { status: 'priced', currency: 'CNY', original: 0.2, cny: 0.2, originalMicro: 200000, cnyMicro: 200000 }
  }
  if (!administrator) control.deployment = null
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    requests.push(url)
    if (mode === 'error' || (mode === 'deny-detail' && url.pathname.includes(usageAttempt.id))) {
      return Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: 'Synthetic denied read' } }, { status: 403 })
    }
    if (url.pathname === '/api/model-usage/overview') return Response.json(usageOverview)
    if (url.pathname === '/api/model-usage/pricing') return Response.json(usagePricing)
    if (url.pathname === '/api/model-usage/retention') {
      if (init?.method === 'PUT') {
        writes.push(init)
        if (mode === 'conflict') return Response.json({ error: { code: 'VERSION_CONFLICT', message: 'Synthetic conflict' } }, { status: 409 })
        const update = modelUsageRetentionUpdateSchema.parse(JSON.parse(String(init.body)))
        retention = { ...retention, days: update.days, version: update.expectedVersion + 1 }
      }
      return Response.json(retention)
    }
    if (url.pathname === '/api/model-usage/control') {
      if (init?.method === 'PUT') {
        writes.push(init)
        if (mode === 'conflict') return Response.json({ error: { code: 'VERSION_CONFLICT', message: 'Synthetic conflict' } }, { status: 409 })
        const { expectedVersion, ...policy } = modelUsageControlUpdateSchema.parse(JSON.parse(String(init.body)))
        control = { ...control, workspace: { ...control.workspace, ...policy, tokens: policy.tokens ?? null, cny: policy.cny ?? null, backgroundSharePercent: policy.backgroundSharePercent ?? control.workspace.backgroundSharePercent, version: expectedVersion + 1,
          remaining: policy.requests }, effective: { enabled: policy.enabled, automaticRetries: false } }
      }
      return Response.json(control)
    }
    if (url.pathname.endsWith('/reconcile') || url.pathname.endsWith('/reprice')) {
      writes.push(init!)
      if (mode === 'conflict') return Response.json({ error: { code: 'VERSION_CONFLICT', message: 'Synthetic conflict' } }, { status: 409 })
      const body = JSON.parse(String(init?.body))
      const cost = url.pathname.endsWith('/reprice') ? { status: 'priced' as const, currency: 'USD', original: 0.00042, cny: 0.00294, originalMicro: 420, cnyMicro: 2940 } : null
      const snapshot = cost === null ? null : { provider: usagePricing.prices[0].provider, model: usagePricing.prices[0].model,
        price: { version: 'prices-v2', currency: 'USD', rates: usagePricing.prices[0].rates }, exchangeRate: { version: 'fx-v2', cnyPerUnit: 7 } }
      attempt = { ...attempt, accounting: { totalTokens: body.totalTokens ?? attempt.accounting?.totalTokens ?? attempt.usage.totalTokens,
        cny: body.cny ?? cost?.cny ?? attempt.accounting?.cny ?? attempt.cost.cny }, ...(cost === null ? {} : { effectiveCost: cost }),
        corrections: [...attempt.corrections, { revision: body.expectedRevision + 1, at: '2026-10-21T01:00:00.000Z', actorId: 'synthetic-admin',
          evidence: body.evidence, kind: cost === null ? 'reconcile' : 'reprice', totalTokens: body.totalTokens ?? null,
          cny: body.cny ?? cost?.cny ?? null, cost, priceSnapshot: snapshot }] }
      return Response.json(attempt)
    }
    if (url.pathname === '/api/model-usage/requests') return Response.json({ items: mode === 'empty' || mode === 'compacted' ? [] : [attempt], total: mode === 'empty' || mode === 'compacted' ? 0 : total })
    if (url.pathname === `/api/model-usage/requests/${usageAttempt.id}`) return Response.json(attempt)
    throw new Error(`Unexpected URL: ${url}`)
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const session = administrator ? { ...usageSession, actor: { ...usageSession.actor, roleCode: 'administrator' as const } } : usageSession
  render(<QueryClientProvider client={client}><ModelUsageWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
  return { requests, writes, user: userEvent.setup() }
}

it('validates retention days and saves a custom period or permanent retention with a version and idempotency key', async () => {
  const { writes, user } = setup(1, 'normal', true)
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  const retention = await screen.findByRole('region', { name: '明细保留期' })
  expect((within(retention).getByLabelText('保留天数') as HTMLInputElement).value).toBe('90')
  for (const invalid of ['', '0', '-1', '1.5', '9007199254740992']) {
    fireEvent.change(within(retention).getByLabelText('保留天数'), { target: { value: invalid } })
    await user.click(within(retention).getByRole('button', { name: '保存保留期' }))
    expect(within(retention).getByRole('alert').textContent).toContain('保留天数必须是有效正整数，或选择永久保留。')
  }
  expect(writes).toHaveLength(0)
  fireEvent.change(within(retention).getByLabelText('保留天数'), { target: { value: '137' } })
  await user.click(within(retention).getByRole('button', { name: '保存保留期' }))
  expect(await within(retention).findByText('明细保留期已保存')).toBeTruthy()
  expect(JSON.parse(String(writes[0]?.body))).toEqual({ days: 137, expectedVersion: 1 })
  expect(new Headers(writes[0]?.headers).get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/)
  await user.click(within(retention).getByRole('checkbox', { name: '永久保留' }))
  await user.click(within(retention).getByRole('button', { name: '保存保留期' }))
  await waitFor(() => expect(writes).toHaveLength(2))
  expect(JSON.parse(String(writes[1]?.body))).toEqual({ days: null, expectedVersion: 2 })
})

it('keeps a retention draft after a conflict without retrying the write', async () => {
  const { writes, user } = setup(1, 'conflict', true)
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  const retention = await screen.findByRole('region', { name: '明细保留期' })
  fireEvent.change(within(retention).getByLabelText('保留天数'), { target: { value: '137' } })
  await user.click(within(retention).getByRole('button', { name: '保存保留期' }))
  expect(await within(retention).findByText('保留期已被其他管理员修改，请刷新用量后重新编辑。')).toBeTruthy()
  expect((within(retention).getByLabelText('保留天数') as HTMLInputElement).value).toBe('137')
  expect(within(retention).queryByText('明细保留期已保存')).toBeNull()
  expect(writes).toHaveLength(1)
})

it('preserves historical totals with no retained details and keeps retention read-only for members', async () => {
  const { user } = setup(0, 'compacted')
  expect((await screen.findByRole('region', { name: '已派发请求' })).textContent).toContain('3')
  expect(await screen.findByText('当前没有可查看的请求明细')).toBeTruthy()
  expect(screen.queryByText('暂无模型调用')).toBeNull()
  const notice = screen.getByText('明细保留与历史汇总').closest('details')!
  expect(notice.textContent).toContain('已清理的明细不能恢复、逐次核对或补算')
  expect(notice.textContent).toContain('清理不会将用量归零或产生新额度')
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  const retention = await screen.findByRole('region', { name: '明细保留期' })
  expect(retention.textContent).toContain('90 天')
  expect(within(retention).getByText('3')).toBeTruthy()
  expect(within(retention).getByText('仅管理员可修改明细保留期。')).toBeTruthy()
  expect(within(retention).queryByRole('checkbox')).toBeNull()
  expect(within(retention).queryByRole('button', { name: '保存保留期' })).toBeNull()
  await user.click(screen.getByRole('tab', { name: '计价说明' }))
  expect(screen.getByText('明细保留与历史汇总')).toBeTruthy()
})

it('shows known usage separately from unknown values and reads historical request detail', async () => {
  const { requests, user } = setup()
  const total = await screen.findByRole('region', { name: '已派发请求' })
  expect(total.textContent).toContain('3')
  expect(screen.getByRole('region', { name: '已知 Token' }).textContent).toContain('120')
  expect(screen.getByRole('region', { name: '已知输入 Token' }).textContent).toContain('120')
  expect(screen.getByRole('region', { name: '已知输出 Token' }).textContent).toContain('未知')
  expect(screen.getByRole('region', { name: '已知输出 Token' }).textContent).toContain('2 次请求的此项用量不完整')
  for (const name of ['调用趋势', '功能分布']) {
    const table = screen.getByRole('table', { name })
    expect(within(table).getByRole('columnheader', { name: '已知输入 Token' })).toBeTruthy()
    expect(within(table).getByRole('columnheader', { name: '已知输出 Token' })).toBeTruthy()
  }
  expect(screen.getByRole('region', { name: '人民币费用' }).textContent).toContain('暂未计价')
  expect(screen.getByText(/已预占 Token: 200 \+ 1 次未决占用无可信上界/)).toBeTruthy()
  expect(screen.getByText(/已预占人民币: 0.12 \+ 1 次未决占用无可信上界/)).toBeTruthy()
  expect(screen.getByText(/已覆盖后台直接模型调用、内置临床助手（含自带密钥 BYOK 与侧边追问\/压缩）、经宿主桥接发起的调用及独立医生代问识别/)).toBeTruthy()
  expect(screen.getByText(/其他外部宿主原生会话及插件发起的调用不在覆盖范围/)).toBeTruthy()
  await user.click(await screen.findByRole('button', { name: '查看请求详情' }))
  const detail = await screen.findByRole('region', { name: '请求详情' })
  expect(document.activeElement).toBe(detail)
  expect(within(detail).getByText('已派发')).toBeTruthy()
  expect(within(detail).getByText('服务商原始 Token 计数')).toBeTruthy()
  expect(within(detail).getByText('缓存读取 Token')).toBeTruthy()
  expect(within(detail).getByText('缓存写入 Token')).toBeTruthy()
  expect(within(detail).getByText('historical-actual-model')).toBeTruthy()
  expect(within(detail).getByText('verification-2')).toBeTruthy()
  expect(within(detail).getByText('task-synthetic')).toBeTruthy()
  expect(within(detail).getByText('turn-a')).toBeTruthy()
  expect(within(detail).getByText('source-b')).toBeTruthy()
  expect(within(detail).getByText('document-c')).toBeTruthy()
  expect(requests.some(url => url.pathname === `/api/model-usage/requests/${usageAttempt.id}`)).toBe(true)
  await user.click(within(detail).getByRole('button', { name: '收起详情' }))
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '查看请求详情' }))
})

it('lets administrators persist a zero request quota and switch back to unlimited without changing deployment policy', async () => {
  const { writes, user } = setup(1, 'normal', true)
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  await user.click(await screen.findByRole('checkbox', { name: '请求次数无限' }))
  fireEvent.change(screen.getByLabelText('请求次数上限'), { target: { value: '-1' } })
  await user.click(screen.getByRole('button', { name: '保存工作区策略' }))
  expect(screen.getByRole('alert').textContent).toContain('请求次数必须是非负整数，或选择无限')
  const limit = screen.getByLabelText('请求次数上限')
  expect(limit.getAttribute('aria-invalid')).toBe('true')
  const errorId = screen.getByRole('alert').id
  expect(errorId).not.toBe('')
  expect(limit.getAttribute('aria-describedby')?.split(' ')).toContain(errorId)
  expect(limit.closest('[data-invalid]')?.contains(screen.getByRole('alert'))).toBe(true)
  expect(writes).toHaveLength(0)
  fireEvent.change(screen.getByLabelText('请求次数上限'), { target: { value: '0' } })
  await user.click(screen.getByRole('checkbox', { name: '启用模型生成' }))
  await user.click(screen.getByRole('checkbox', { name: '允许自动重试' }))
  await user.click(screen.getByRole('button', { name: '保存工作区策略' }))
  expect(await screen.findByText('工作区策略已保存')).toBeTruthy()
  expect(JSON.parse(String(writes[0]?.body))).toEqual({ expectedVersion: 1, enabled: false, requests: 0, tokens: null, cny: null, automaticRetries: false })
  expect(new Headers(writes[0]?.headers).get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/)
  expect(within(screen.getByRole('region', { name: '部署控制（只读）' })).getByText('6')).toBeTruthy()
  await user.click(screen.getByRole('checkbox', { name: '请求次数无限' }))
  await user.click(screen.getByRole('button', { name: '保存工作区策略' }))
  await waitFor(() => expect(writes).toHaveLength(2))
  expect(JSON.parse(String(writes[1]?.body))).toEqual({ expectedVersion: 2, enabled: false, requests: null, tokens: null, cny: null, automaticRetries: false })
})

it('saves independent Token and CNY limits and keeps explicit zero distinct from unlimited', async () => {
  const { writes, user } = setup(1, 'normal', true)
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  await user.click(await screen.findByRole('checkbox', { name: 'Token 无限' }))
  await user.click(screen.getByRole('checkbox', { name: '人民币费用无限' }))
  fireEvent.change(screen.getByLabelText('Token 上限'), { target: { value: '5000' } })
  fireEvent.change(screen.getByLabelText('人民币费用上限'), { target: { value: '0' } })
  await user.click(screen.getByRole('button', { name: '保存工作区策略' }))
  await screen.findByText('工作区策略已保存')
  expect(JSON.parse(String(writes[0]?.body))).toMatchObject({ requests: null, tokens: 5000, cny: 0 })
  expect(screen.getByText(/缺少可信 Token 上界/)).toBeTruthy()
  const deployment = screen.getByRole('region', { name: '部署控制（只读）' })
  expect(deployment.textContent).toContain('1 次未决占用无可信上界')
  expect(within(deployment).getAllByText('未知')).toHaveLength(2)
  await user.click(screen.getByRole('checkbox', { name: 'Token 无限' }))
  await user.click(screen.getByRole('checkbox', { name: '人民币费用无限' }))
  await user.click(screen.getByRole('button', { name: '保存工作区策略' }))
  await waitFor(() => expect(writes).toHaveLength(2))
  expect(JSON.parse(String(writes[1]?.body))).toMatchObject({ tokens: null, cny: null })
})

it('reconciles unknown dimensions separately with evidence and preserves original provider usage', async () => {
  const { user, writes } = setup(1, 'normal', true)
  await user.click(await screen.findByRole('button', { name: '查看请求详情' }))
  await user.click(screen.getByRole('button', { name: '核对待确认用量' }))
  const dialog = screen.getByRole('dialog', { name: '核对待确认用量' })
  await user.type(within(dialog).getByLabelText('依据引用'), 'bill:synthetic-1')
  await user.type(within(dialog).getByLabelText('总 Token'), '150')
  await user.click(within(dialog).getByRole('button', { name: '确认核对' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(JSON.parse(String(writes[0]?.body))).toEqual({ expectedRevision: 0, evidence: 'bill:synthetic-1', totalTokens: 150 })
  expect(new Headers(writes[0]?.headers).get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/)
  await user.click(screen.getByRole('button', { name: '核对待确认用量' }))
  const second = screen.getByRole('dialog', { name: '核对待确认用量' })
  expect(within(second).queryByLabelText('总 Token')).toBeNull()
  await user.type(within(second).getByLabelText('依据引用'), 'bill:synthetic-2')
  await user.type(within(second).getByLabelText('人民币费用'), '0')
  await user.click(within(second).getByRole('button', { name: '确认核对' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(JSON.parse(String(writes[1]?.body))).toEqual({ expectedRevision: 1, evidence: 'bill:synthetic-2', cny: 0 })
  const detail = screen.getByRole('region', { name: '请求详情' })
  expect(within(detail).getByText('bill:synthetic-1')).toBeTruthy()
  expect(within(detail).getByText('bill:synthetic-2')).toBeTruthy()
  expect(within(detail).queryByRole('button', { name: '核对待确认用量' })).toBeNull()
  expect(within(detail).getByText('服务商原始 Token 计数').parentElement?.textContent).toContain('未知')
})

it('confirms an unknown dispatch with evidence alone when its consumption is already known', async () => {
  const { user, writes } = setup(1, 'known-consumption', true)
  await user.click(await screen.findByRole('button', { name: '查看请求详情' }))
  await user.click(screen.getByRole('button', { name: '核对待确认用量' }))
  const dialog = screen.getByRole('dialog', { name: '核对待确认用量' })
  expect(within(dialog).queryByLabelText('总 Token')).toBeNull()
  expect(within(dialog).queryByLabelText('人民币费用')).toBeNull()
  await user.type(within(dialog).getByLabelText('依据引用'), 'bill:known-consumption')
  await user.click(within(dialog).getByRole('button', { name: '确认核对' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(JSON.parse(String(writes[0]?.body))).toEqual({ expectedRevision: 0, evidence: 'bill:known-consumption' })
  expect(screen.queryByRole('button', { name: '核对待确认用量' })).toBeNull()
  expect(screen.getByText('bill:known-consumption')).toBeTruthy()
})

it('shows a read-only versioned price table and explicitly reprices a retained request', async () => {
  const { user, writes } = setup(1, 'known-usage', true)
  await user.click(await screen.findByRole('button', { name: '查看请求详情' }))
  await user.click(screen.getByRole('button', { name: '按当前价表补算' }))
  const dialog = screen.getByRole('dialog', { name: '按当前价表补算' })
  await user.type(within(dialog).getByLabelText('依据引用'), 'ticket:reprice-1')
  await user.click(within(dialog).getByRole('button', { name: '确认补算' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(JSON.parse(String(writes[0]?.body))).toEqual({ expectedRevision: 0, evidence: 'ticket:reprice-1' })
  const detail = screen.getByRole('region', { name: '请求详情' })
  expect(within(detail).getByText('0.00042')).toBeTruthy()
  expect(within(detail).getByText('prices-v2')).toBeTruthy()
  expect(within(detail).getByText('fx-v2')).toBeTruthy()
  await user.click(screen.getByRole('tab', { name: '计价说明' }))
  expect(await screen.findByText('prices-v2')).toBeTruthy()
  expect(screen.getByText('fx-v2')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('keeps correction evidence after a revision conflict and never automatically repeats the write', async () => {
  const { user, writes } = setup(1, 'conflict', true)
  await user.click(await screen.findByRole('button', { name: '查看请求详情' }))
  await user.click(screen.getByRole('button', { name: '核对待确认用量' }))
  const dialog = screen.getByRole('dialog', { name: '核对待确认用量' })
  await user.click(within(dialog).getByRole('button', { name: '确认核对' }))
  expect(within(dialog).getByRole('alert').textContent).toContain('请填写有效依据引用')
  expect(writes).toHaveLength(0)
  await user.type(within(dialog).getByLabelText('依据引用'), 'bill:conflict')
  await user.type(within(dialog).getByLabelText('总 Token'), '150')
  await user.click(within(dialog).getByRole('button', { name: '确认核对' }))
  expect(await within(dialog).findByText('记录已被其他管理员修订，请刷新后核对。')).toBeTruthy()
  expect((within(dialog).getByLabelText('依据引用') as HTMLInputElement).value).toBe('bill:conflict')
  expect(writes).toHaveLength(1)
})

it('keeps the administrator draft and reports a version conflict without claiming the policy was saved', async () => {
  const { writes, user } = setup(1, 'conflict', true)
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  await user.click(await screen.findByRole('checkbox', { name: '请求次数无限' }))
  fireEvent.change(screen.getByLabelText('请求次数上限'), { target: { value: '5' } })
  await user.click(screen.getByRole('button', { name: '保存工作区策略' }))
  expect(await screen.findByText('策略已被其他管理员修改，请刷新用量后重新编辑。')).toBeTruthy()
  expect(screen.queryByText('工作区策略已保存')).toBeNull()
  expect((screen.getByLabelText('请求次数上限') as HTMLInputElement).value).toBe('5')
  expect(writes).toHaveLength(1)
})

it('clears unapplied filters and blocks invalid date ranges before reading', async () => {
  const { requests, user } = setup()
  await screen.findByRole('region', { name: '已派发请求' })
  await user.click(screen.getByText('筛选用量'))
  await user.type(screen.getByLabelText('病例 ID'), 'not-yet-applied')
  await user.click(screen.getByRole('button', { name: '重置' }))
  expect((screen.getByLabelText('病例 ID') as HTMLInputElement).value).toBe('')
  fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2026-10-21' } })
  fireEvent.change(screen.getByLabelText('结束日期'), { target: { value: '2026-10-20' } })
  const before = requests.length
  await user.click(screen.getByRole('button', { name: '应用筛选' }))
  expect(screen.getByRole('alert').textContent).toContain('开始日期不能晚于结束日期')
  expect(requests).toHaveLength(before)
})

it('shows an empty state and read failures without inventing totals or unauthorized detail', async () => {
  const { user } = setup(1, 'deny-detail')
  await user.click(await screen.findByRole('button', { name: '查看请求详情' }))
  expect(await screen.findByText('请求详情读取失败或已无权访问')).toBeTruthy()
  expect(screen.queryByText('turn-a')).toBeNull()
  cleanup()
  setup(0, 'empty')
  expect(await screen.findByText('当前没有可查看的请求明细')).toBeTruthy()
  cleanup()
  setup(0, 'error')
  expect((await screen.findAllByText('模型用量读取失败')).length).toBeGreaterThan(0)
  expect(screen.queryByRole('region', { name: '已派发请求' })).toBeNull()
})

it('applies filters to real overview and request queries, paginates, and keeps policy read-only', async () => {
  const { requests, user } = setup(51)
  await screen.findByRole('region', { name: '已派发请求' })
  await user.click(screen.getByText('筛选用量'))
  fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2026-10-19' } })
  fireEvent.change(screen.getByLabelText('结束日期'), { target: { value: '2026-10-20' } })
  await user.type(screen.getByLabelText('服务商'), 'synthetic-provider')
  await user.type(screen.getByLabelText('模型', { exact: true }), 'historical-actual-model')
  await user.type(screen.getByLabelText('病例 ID'), 'case-synthetic')
  await user.click(screen.getByRole('combobox', { name: '功能' }))
  await user.click(await screen.findByRole('option', { name: '诊疗建议核验' }))
  await user.click(screen.getByRole('combobox', { name: '结果' }))
  await user.click(await screen.findByRole('option', { name: '结果未知' }))
  await user.click(screen.getByRole('button', { name: '应用筛选' }))
  await waitFor(() => expect(requests.filter(url => url.searchParams.get('caseId') === 'case-synthetic')).toHaveLength(2))
  const parameters = Object.fromEntries(requests.at(-1)!.searchParams)
  expect(parameters).toMatchObject({ from: '2026-10-19', to: '2026-10-20', provider: 'synthetic-provider',
    model: 'historical-actual-model', caseId: 'case-synthetic', status: 'unknown', feature: 'doctor_recommendation_verification' })
  await user.click(screen.getByRole('tab', { name: '请求明细' }))
  await screen.findByRole('button', { name: '查看请求详情' })
  await user.click(screen.getByRole('button', { name: '下一页' }))
  await waitFor(() => expect(requests.some(url => url.pathname.endsWith('/requests') && url.searchParams.get('offset') === '25')).toBe(true))
  await user.click(screen.getByRole('tab', { name: '用量总览' }))
  await waitFor(() => expect(requests.at(-1)?.searchParams.get('offset')).toBe('0'))
  expect(requests.at(-1)?.searchParams.get('limit')).toBe('5')
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  const workspace = await screen.findByRole('region', { name: '工作区控制' })
  expect(within(workspace).getAllByText('无限')).toHaveLength(6)
  expect(within(workspace).queryByRole('button', { name: '保存工作区策略' })).toBeNull()
  expect(screen.getByText('仅管理员可修改工作区控制。')).toBeTruthy()
  expect(screen.queryByRole('region', { name: '部署控制（只读）' })).toBeNull()
  expect(screen.getByText('部署已关闭自动重试')).toBeTruthy()
  expect(screen.getByRole('region', { name: '待办与恢复' }).textContent).toContain('2')
  await user.click(screen.getByRole('tab', { name: '计价说明' }))
  expect(screen.getByText(/未知金额不表示免费/)).toBeTruthy()
})

it('renders feature-scoped rejections, concurrency dimension, and new background feature labels without adding a feature-quota editor', async () => {
  const controlWithFeatureRejection = {
    ...usageControl,
    lastRejection: {
      code: 'MODEL_CONCURRENCY_LIMIT' as const,
      scope: 'feature' as const,
      feature: 'clinical_digest' as const,
      at: '2026-12-09T09:05:00.000Z',
      dimension: 'concurrency' as const,
      remaining: 0,
      required: 1,
    },
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/model-usage/overview') {
      return Response.json({
        ...usageOverview,
        features: [
          { feature: 'previsit_intake', requests: 1, knownTokens: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownInputTokenRequests: 0, unknownOutputTokenRequests: 0 },
          { feature: 'followup_agent', requests: 1, knownTokens: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownInputTokenRequests: 0, unknownOutputTokenRequests: 0 },
          { feature: 'clinical_digest', requests: 1, knownTokens: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownInputTokenRequests: 0, unknownOutputTokenRequests: 0 },
          { feature: 'background_draft', requests: 1, knownTokens: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownInputTokenRequests: 0, unknownOutputTokenRequests: 0 },
          { feature: 'external_document_extraction', requests: 1, knownTokens: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownInputTokenRequests: 0, unknownOutputTokenRequests: 0 },
        ],
      })
    }
    if (url.pathname === '/api/model-usage/requests') return Response.json({ items: [], total: 0 })
    if (url.pathname === '/api/model-usage/retention') {
      return Response.json({ days: 90, version: 1, compactedRequests: 0, lastCompactedAt: null })
    }
    if (url.pathname === '/api/model-usage/control') return Response.json(controlWithFeatureRejection)
    throw new Error(`Unexpected URL: ${url}`)
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const adminSession = { ...usageSession, actor: { ...usageSession.actor, roleCode: 'administrator' as const } }
  render(<QueryClientProvider client={client}><ModelUsageWorkspace locale="zh-CN" session={adminSession} /></QueryClientProvider>)

  const distribution = await screen.findByRole('table', { name: '功能分布' })
  for (const label of ['诊前预问诊', '随访智能体', '后台预消化', '后台起草', '外院单据提取']) {
    expect(within(distribution).getByText(label)).toBeTruthy()
  }

  const user = userEvent.setup()
  await user.click(screen.getByRole('tab', { name: '额度与策略' }))
  expect(await screen.findByText('功能（后台预消化）功能并发调用达到上限')).toBeTruthy()
  expect(screen.getByText(/剩余并发: 0 · 需要预占: 1/)).toBeTruthy()
})
