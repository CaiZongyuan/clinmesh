// @vitest-environment jsdom
import { PortalContainerProvider } from '@clinmesh/ui/components/portal-context'
import { elementOf } from '@clinmesh/ui/lib/ui-sdk-bridge'
import { clinmeshUiAgentBridge as bridge } from '../../shell/ui-agent-bridge.ts'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import { inpatientInvestigationResponseSchema, inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { InpatientInvestigations } from './inpatient-investigations.tsx'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { signOut } from '../../shell/api-client.ts'

const session: SessionContext = { actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'scenario-run-1', practitionerRoleId: 'role-doctor', roleCode: 'inpatient-doctor', locationId: 'doctor-room' }, user: { id: 'user-doctor', name: '合成住院医生', email: 'inpatient-doctor@demo.clinmesh.local' }, availableRoles: [] }
const admission = inpatientAdmissionSchema.parse({ id: 'admission-1', patientId: 'patient-1', patientName: '合成取消患者', inpatientNumber: 'ZY-SYNTHETIC', admissionRoute: 'direct', wardId: 'ward-general', organizationId: 'organization-inpatient', status: 'admitted', financialStatus: 'open', recordStatus: 'open', registeredAt: '2026-08-24T09:00:00+08:00', admittedAt: '2026-08-24T09:10:00+08:00', depositFen: 0, chargesFen: 0, versionId: '2' })
type Facts = ReturnType<typeof inpatientInvestigationsSchema.parse>
const makeRequest = (index: number) => ({ id: `request-${index}`, catalogItemId: `laboratory-${index}`, indicationCode: 'routine', referenceConcept: { id: `concept-${index}`, code: `LAB-${index}`, display: `合成检验项目${index}`, sourceLocator: `synthetic:${index}`, system: 'https://synthetic.invalid/laboratory', version: '1' }, serviceRequestId: `service-${index}`, serviceRequestVersion: '1', taskId: `task-${index}`, taskVersion: '1', version: 1, status: 'issued', previousReports: [] })
const clients: QueryClient[] = []
const prefix = 'clinmesh.inpatient-investigation-actions:v1:'
function fixture(count = 2, options: { dropResponse?: number; rejectRequest?: number; receiptFailures?: number; holdResponse?: number } = {}) {
  let facts = inpatientInvestigationsSchema.parse({ admissionId: admission.id, laboratoryRequests: Array.from({ length: count }, (_, index) => makeRequest(index + 1)), imagingRequests: [], sent: [] })
  const posts: { path: string; key: string | null; input: { requestId: string; expectedRequestVersion: number; taskVersion: string; serviceRequestVersion: string } }[] = []
  const receipts = new Map<string, ReturnType<typeof inpatientInvestigationResponseSchema.parse>>(), receiptKeys: string[] = []
  let releaseResponse: () => void = () => undefined
  const gate = new Promise<void>(resolve => { releaseResponse = resolve })
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/auth/context') return Response.json(session)
    if (path === '/api/auth/sign-out') return Response.json({})
    if (path.includes('/clinical-changesets?')) return Response.json({ subjectKind: 'inpatient', subjectId: facts.admissionId, changeset: null })
    if (path.includes('/agent-actions/proposals?')) return Response.json({ items: [], total: 0, limit: 100, offset: 0 })
    if (path.endsWith('/surgeries')) return Response.json({ admissionId: facts.admissionId, encounterVersion: '2', virtualTime: '2026-08-24T01:00:00Z', requests: [], executions: [] })
    if (path.endsWith('/investigation-catalog')) return Response.json({ items: [] })
    if (path.endsWith('/investigations')) return Response.json(facts)
    if (path.startsWith('/api/his/v1/command-receipts?')) {
      const key = new URL(path, 'http://localhost').searchParams.get('idempotencyKey')!
      receiptKeys.push(key)
      if (options.receiptFailures) { options.receiptFailures -= 1; return Response.json({ error: { code: 'SYNTHETIC_RECEIPT_UNAVAILABLE', message: '合成回执读取暂不可用' } }, { status: 503 }) }
      return Response.json({ operationId: new URL(path, 'http://localhost').searchParams.get('operationId'), idempotencyKey: key, status: 'completed', response: receipts.get(key)! })
    }
    if (init?.method === 'POST') {
      const { input } = JSON.parse(String(init.body)), key = new Headers(init.headers).get('idempotency-key')
      posts.push({ path, key, input })
      if (options.rejectRequest === posts.length) return Response.json({ error: { code: 'INPATIENT_INVESTIGATION_VERSION_CONFLICT', message: 'Private upstream Task version conflict' } }, { status: 409 })
      const original = facts.laboratoryRequests.find(item => item.id === input.requestId)!, retry = path.endsWith('/retry')
      facts = { ...facts, laboratoryRequests: facts.laboratoryRequests.map(item => item.id === input.requestId ? { ...item, status: retry ? 'in-progress' : 'cancelled', version: item.version + 1, serviceRequestVersion: String(BigInt(item.serviceRequestVersion) + (retry ? 0n : 1n)), taskVersion: String(BigInt(item.taskVersion) + 1n) } : item) }
      const response = inpatientInvestigationResponseSchema.parse({ auditId: 'audit-synthetic', requestId: 'http-synthetic', warnings: [], effects: [...(!retry ? [{ kind: 'updated', reference: `ServiceRequest/${original.serviceRequestId}`, versionId: String(BigInt(original.serviceRequestVersion) + 1n) }] : []), { kind: 'updated', reference: `Task/${original.taskId}`, versionId: String(BigInt(original.taskVersion) + 1n) }], data: facts })
      receipts.set(key!, response)
      if (options.holdResponse === posts.length) await gate
      if (options.dropResponse === posts.length) throw new TypeError('合成已提交但响应丢失')
      return Response.json(response)
    }
    throw new Error(`Unexpected request ${path}`)
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); clients.push(client)
  function Content({ context, stay }: { context: SessionContext; stay: typeof admission }) {
    const write = useInpatientWriteIntent(context, () => client.invalidateQueries({ queryKey: ['inpatient'] }))
    return <InpatientInvestigations admission={stay} session={context} locale="zh-CN" write={write} />
  }
  const mount = (context = session, stay = admission, container?: HTMLElement) => render(<QueryClientProvider client={client}><PortalContainerProvider container={container?.ownerDocument.body ?? null}><Content context={context} stay={stay} /></PortalContainerProvider></QueryClientProvider>, container ? { container } : {})
  return { mount, posts, receiptKeys, releaseResponse, read: () => facts, update: (value: Facts) => { facts = value }, refresh: () => client.invalidateQueries({ queryKey: ['inpatient'] }), client }
}
async function enterSelection(user: ReturnType<typeof userEvent.setup>, action: 'cancel' | 'retry' = 'cancel', root = screen) {
  await user.click(await root.findByRole('button', { name: '更多' }))
  await user.click(screen.getByRole('menuitem', { name: action === 'cancel' ? '多选取消申请' : '多选失败重试' }))
}
async function selectAll(user: ReturnType<typeof userEvent.setup>, action: 'cancel' | 'retry' = 'cancel') {
  await enterSelection(user, action)
  await user.click(screen.getByRole('button', { name: action === 'cancel' ? '全选本页可取消申请' : '全选本页可重新生成' }))
}
async function openConfirmation(user: ReturnType<typeof userEvent.setup>, action: 'cancel' | 'retry' = 'cancel') {
  await user.click(screen.getByRole('button', { name: action === 'cancel' ? '集中取消申请' : '集中重新生成' }))
  return screen.getByRole('dialog', { name: action === 'cancel' ? '集中取消检查申请' : '集中重试结果生成' })
}
async function confirm(user: ReturnType<typeof userEvent.setup>, action: 'cancel' | 'retry' = 'cancel') {
  const dialog = await openConfirmation(user, action)
  await user.click(within(dialog).getByRole('button', { name: action === 'cancel' ? '确认取消申请' : '确认重新生成' }))
}
beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }) })
afterEach(async () => { cleanup(); clients.forEach(client => client.clear()); clients.length = 0; await act(async () => { await Promise.resolve() }); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it.each([0, 1, 2])('检查可处理记录为 %i 项时，默认行内操作，按需进入多选且选中才显示操作条', async count => {
  const s = fixture(count), user = userEvent.setup(); s.mount()
  await screen.findByRole('button', { name: '开立住院检查' })
  if (count) await screen.findByText('合成检验项目1')
  expect(screen.queryByRole('checkbox', { name: /^选择取消申请/ })).toBeNull()
  expect(screen.queryByRole('region', { name: '集中取消申请操作' })).toBeNull()
  expect(screen.queryAllByRole('button', { name: '取消申请' })).toHaveLength(count)
  if (count < 2) expect(screen.queryByRole('button', { name: '更多' })).toBeNull()
  else {
    await enterSelection(user)
    expect(screen.queryByRole('region', { name: '集中取消申请操作' })).toBeNull()
    await user.click(screen.getByRole('checkbox', { name: '选择取消申请：合成检验项目1' }))
    expect(screen.getByRole('region', { name: '集中取消申请操作' })).toBeDefined()
    expect(s.posts).toHaveLength(0)
  }
})

it('单项取消仍由人确认，原版本与申请完整保留，不自动退款', async () => {
  const s = fixture(1), user = userEvent.setup(); s.mount()
  await user.click(await screen.findByRole('button', { name: '取消申请' }))
  const dialog = screen.getByRole('dialog', { name: '集中取消检查申请' })
  expect(dialog.textContent).toContain('不自动退款')
  expect(s.posts).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(s.read().laboratoryRequests[0]?.status).toBe('cancelled'))
  expect(s.posts[0]?.input).toMatchObject({ requestId: 'request-1', expectedRequestVersion: 1, taskVersion: '1', serviceRequestVersion: '1' })
  expect(s.read().laboratoryRequests).toHaveLength(1)
})

it('多选重试只接受有资格的失败项，不支持项禁选，确认前不发请求', async () => {
  const s = fixture(3), user = userEvent.setup()
  s.update({ ...s.read(), laboratoryRequests: s.read().laboratoryRequests.map((item, index) => ({ ...item, status: 'generation-failed', generationError: { code: index === 2 ? 'INVESTIGATION_UNSUPPORTED' : 'SYNTHETIC_PROVIDER_UNAVAILABLE', message: 'Private upstream detail' } })) }); s.mount()
  await enterSelection(user, 'retry')
  expect(screen.getByRole('checkbox', { name: '选择重新生成：合成检验项目3' })).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: '全选本页可重新生成' }))
  const dialog = await openConfirmation(user, 'retry')
  expect(within(dialog).getAllByRole('article')).toHaveLength(2)
  expect(dialog.textContent).not.toContain('Private upstream detail')
  expect(s.posts).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: '确认重新生成' }))
  await waitFor(() => expect(s.posts).toHaveLength(2))
  expect(s.posts.every(post => post.path.endsWith('/retry'))).toBe(true)
  expect(s.read().laboratoryRequests.map(item => item.status)).toEqual(['in-progress', 'in-progress', 'generation-failed'])
  expect(screen.getByRole('region', { name: '重新生成逐项结果' }).textContent).toContain('等待报告')
})

it.each([false, true])('第二项响应丢失时停止第三项，重挂后查原回执且不重复执行，退出=%s', async logout => {
  const s = fixture(3, { dropResponse: 2 }), user = userEvent.setup(), first = s.mount()
  await selectAll(user); await confirm(user)
  const recover = await screen.findByRole('button', { name: '恢复原取消申请' })
  await waitFor(() => expect(recover).toHaveProperty('disabled', false))
  expect(s.posts).toHaveLength(2)
  expect(s.read().laboratoryRequests.map(item => item.status)).toEqual(['cancelled', 'cancelled', 'issued'])
  const originalKey = s.posts[1]!.key
  if (logout) await act(async () => { await signOut() })
  first.unmount(); s.mount()
  const restored = await screen.findByRole('button', { name: '恢复原取消申请' })
  await user.click(restored)
  await waitFor(() => expect(s.receiptKeys).toEqual([originalKey]))
  expect(s.posts).toHaveLength(2)
  expect(s.read().laboratoryRequests[2]?.status).toBe('issued')
})

it('核对窗口只显示中文临床指征与安全说明', async () => {
  const s = fixture(), user = userEvent.setup()
  s.update({ ...s.read(), laboratoryRequests: s.read().laboratoryRequests.map(item => ({ ...item, indicationCode: 'clinical-assessment', status: 'generation-failed', generationError: { code: 'AI_REQUEST_FAILED', message: 'Provider private upstream error' } })) }); s.mount()
  await selectAll(user)
  const dialog = await openConfirmation(user)
  expect(dialog.textContent).toContain('临床评估')
  expect(dialog.textContent).toContain('取消理由：不再需要')
  expect(dialog.textContent).not.toContain('clinical-assessment')
  expect(dialog.textContent).not.toContain('Provider private upstream error')
  expect(s.posts).toHaveLength(0)
})

it('当前页全选最多20条，跨页搜索保留选择，清空选择后紧凑操作条消失', async () => {
  const s = fixture(26), user = userEvent.setup(); s.mount()
  await selectAll(user)
  expect(screen.getByRole('region', { name: '集中取消申请操作' }).textContent).toContain('已选 10 项')
  await user.click(screen.getByRole('button', { name: '下一页' })); await user.click(screen.getByRole('button', { name: '全选本页可取消申请' }))
  expect(screen.getByRole('region', { name: '集中取消申请操作' }).textContent).toContain('已选 20 项')
  await user.click(screen.getByRole('button', { name: '下一页' })); await user.click(screen.getByRole('button', { name: '全选本页可取消申请' }))
  expect(screen.getByText('每次最多选择20条，请核对可处理记录。')).toBeDefined()
  await user.type(screen.getByRole('textbox', { name: '搜索待处理检查申请' }), '项目26')
  expect(screen.getByRole('checkbox', { name: '选择取消申请：合成检验项目26' }).getAttribute('aria-checked')).toBe('false')
  await user.click(screen.getByRole('button', { name: '清空选择' }))
  expect(screen.queryByRole('region', { name: '集中取消申请操作' })).toBeNull()
  await user.click(screen.getByRole('checkbox', { name: '选择取消申请：合成检验项目26' }))
  expect(screen.getByRole('region', { name: '集中取消申请操作' }).textContent).toContain('已选 1 项')
  const dialog = await openConfirmation(user)
  expect(within(dialog).getAllByRole('article')).toHaveLength(1)
  expect(within(dialog).getByText('合成检验项目26')).toBeDefined()
  expect(s.posts).toHaveLength(0)
})

it.each(['selection', 'inline'] as const)('选满20项清空后释放额度，第21项可通过%s入口确认且仅执行新选择', async entry => {
  const s = fixture(21), user = userEvent.setup(); s.mount()
  await selectAll(user)
  await user.click(screen.getByRole('button', { name: '下一页' }))
  await user.click(screen.getByRole('button', { name: '全选本页可取消申请' }))
  expect(screen.getByRole('region', { name: '集中取消申请操作' }).textContent).toContain('已选 20 项')
  await user.click(screen.getByRole('button', { name: '清空选择' }))
  expect(screen.queryByRole('region', { name: '集中取消申请操作' })).toBeNull()
  if (entry === 'selection') {
    await user.click(screen.getByRole('button', { name: '下一页' }))
    await user.click(screen.getByRole('checkbox', { name: '选择取消申请：合成检验项目21' }))
    expect(screen.getByRole('region', { name: '集中取消申请操作' }).textContent).toContain('已选 1 项')
    await openConfirmation(user)
  } else {
    await user.click(screen.getByRole('button', { name: '退出多选' }))
    const row = screen.getByText('合成检验项目21').closest('article')!
    await user.click(within(row).getByRole('button', { name: '取消申请' }))
  }
  const dialog = screen.getByRole('dialog', { name: '集中取消检查申请' })
  expect(within(dialog).getAllByRole('article')).toHaveLength(1)
  expect(within(dialog).getByText('合成检验项目21')).toBeDefined()
  expect(s.posts).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(s.posts).toHaveLength(1))
  expect(s.posts[0]?.input.requestId).toBe('request-21')
  expect(s.read().laboratoryRequests.filter(item => item.status === 'cancelled').map(item => item.id)).toEqual(['request-21'])
})

it('切换账号、岗位、患者或就诊后清空多选，回到原患者也须重新选择', async () => {
  const s = fixture(), user = userEvent.setup(), original = s.mount()
  await selectAll(user); original.unmount()
  for (const context of [{ ...session, user: { ...session.user, id: 'other-user' } }, { ...session, actor: { ...session.actor, practitionerRoleId: 'other-role' } }]) {
    const other = s.mount(context)
    expect(screen.queryByRole('checkbox')).toBeNull(); expect(screen.queryByRole('region', { name: '集中取消申请操作' })).toBeNull(); other.unmount()
  }
  const otherStay = { ...admission, id: 'admission-2', patientId: 'patient-2' }
  s.update({ ...s.read(), admissionId: otherStay.id }); const other = s.mount(session, otherStay)
  expect(screen.queryByRole('checkbox')).toBeNull(); other.unmount()
  s.update({ ...s.read(), admissionId: admission.id }); s.mount(); await enterSelection(user)
  expect(screen.getAllByRole('checkbox').every(box => box.getAttribute('aria-checked') === 'false')).toBe(true)
  expect(s.posts).toHaveLength(0)
})

it('核对后版本改变阻止旧确认，重新选择当前版本后才能执行', async () => {
  const s = fixture(), user = userEvent.setup(); s.mount(); await selectAll(user)
  const dialog = await openConfirmation(user)
  s.update({ ...s.read(), laboratoryRequests: s.read().laboratoryRequests.map(item => ({ ...item, version: 2 })) })
  await user.click(within(dialog).getByRole('button', { name: '确认取消申请' }))
  expect(await within(dialog).findByText('申请内容、状态或所选清单已变化；请返回逐项重新核对，本次未发送。')).toBeDefined()
  expect(s.posts).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: '返回修改' }))
  await user.click(screen.getByRole('button', { name: '清空选择' })); await user.click(screen.getByRole('button', { name: '全选本页可取消申请' })); await confirm(user)
  await waitFor(() => expect(s.posts).toHaveLength(2))
  expect(s.posts.every(post => post.input.expectedRequestVersion === 2)).toBe(true)
})

it('原回执暂时读取失败仍保持未知，后续只查询同一原键，不创建新尝试', async () => {
  const s = fixture(3, { dropResponse: 2, receiptFailures: 1 }), user = userEvent.setup(); s.mount(); await selectAll(user); await confirm(user)
  let recover = await screen.findByRole('button', { name: '恢复原取消申请' })
  await waitFor(() => expect(recover).toHaveProperty('disabled', false)); await user.click(recover)
  await waitFor(() => expect(s.receiptKeys).toHaveLength(1))
  recover = screen.getByRole('button', { name: '恢复原取消申请' }); await waitFor(() => expect(recover).toHaveProperty('disabled', false)); await user.click(recover)
  await waitFor(() => expect(s.receiptKeys).toHaveLength(2))
  expect(s.receiptKeys).toEqual([s.posts[1]!.key, s.posts[1]!.key]); expect(s.posts).toHaveLength(2)
})

it('逐项版本冲突保留具体失败并继续独立余项，人工重试只发失败项', async () => {
  const s = fixture(3, { rejectRequest: 2 }), user = userEvent.setup(); s.mount(); await selectAll(user); await confirm(user)
  await waitFor(() => expect(s.posts).toHaveLength(3))
  const outcomes = await screen.findByRole('region', { name: '取消申请逐项结果' })
  expect(outcomes.textContent).toContain('合成检验项目2')
  expect(outcomes.textContent).not.toContain('Private upstream Task version conflict')
  expect(s.read().laboratoryRequests.map(item => item.status)).toEqual(['cancelled', 'issued', 'cancelled'])
  await user.click(screen.getByRole('button', { name: '退出多选' }))
  await user.click(await screen.findByRole('button', { name: '取消申请' }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(s.posts).toHaveLength(4))
  expect(s.posts[3]!.input.requestId).toBe('request-2')
})

it.each([false, true])('损坏缓存在退出=%s时保留原文并阻止写入，显式丢弃后可重新选择', async logout => {
  const s = fixture(), user = userEvent.setup(), first = s.mount(); await selectAll(user); first.unmount()
  const key = Object.keys(sessionStorage).find(key => key.startsWith(prefix))!, corrupt = '{corrupted'
  sessionStorage.setItem(key, corrupt)
  if (logout) await act(async () => { await signOut() })
  s.mount()
  expect(await screen.findByText('原选择无法可靠读取或保存，已阻止发送。')).toBeDefined()
  expect(sessionStorage.getItem(key)).toBe(corrupt); expect(s.posts).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: '丢弃取消申请待办' }))
  expect(sessionStorage.getItem(key)).toBe(corrupt)
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认丢弃' }))
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
  await selectAll(user); expect(s.posts).toHaveLength(0)
})

it('成功响应后清单保存失败保留原意图，恢复读取原回执且不重复已成功项', async () => {
  const s = fixture(), user = userEvent.setup(); s.mount(); await selectAll(user)
  const dialog = await openConfirmation(user), original = Storage.prototype.setItem
  let failed = false
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (!failed && key.startsWith(prefix) && String(value).includes('"status":"success"')) { failed = true; throw new DOMException('Storage unavailable', 'SecurityError') }
    original.call(this, key, value)
  })
  await user.click(within(dialog).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(failed).toBe(true)); storage.mockRestore()
  const recover = await screen.findByRole('button', { name: '恢复原取消申请' })
  await waitFor(() => expect(recover).toHaveProperty('disabled', false)); await user.click(recover)
  await waitFor(() => expect(s.receiptKeys).toEqual([s.posts[0]!.key]))
  expect(s.posts).toHaveLength(1)
})

it('另一个页面改变所选项目后旧确认窗口拒绝发送未展示的申请', async () => {
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { const id = ++frameId; frames.set(id, callback); return id })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
  const s = fixture(), user = userEvent.setup(), first = s.mount(); await enterSelection(user)
  await user.click(screen.getByRole('checkbox', { name: '选择取消申请：合成检验项目1' }))
  const dialog = await openConfirmation(user)
  // 独立测试文档没有样式表，补齐主测试环境已有的 Popover 显隐支持。
  const otherPage = document.implementation.createHTMLDocument('另一页面')
  Object.defineProperty(otherPage, 'defaultView', { value: window })
  const showPopover = HTMLElement.prototype.showPopover, hidePopover = HTMLElement.prototype.hidePopover
  vi.spyOn(HTMLElement.prototype, 'showPopover').mockImplementation(function (this: HTMLElement) {
    if (this.ownerDocument === otherPage) this.style.display = 'block'
    else showPopover.call(this)
  })
  vi.spyOn(HTMLElement.prototype, 'hidePopover').mockImplementation(function (this: HTMLElement) {
    if (this.ownerDocument === otherPage) this.style.display = 'none'
    else hidePopover.call(this)
  })
  const other = s.mount(session, admission, otherPage.body)
  const more = await within(other.container).findByRole('button', { name: '更多' })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await act(async () => {
      for (let pass = 0; pass < 3; pass++) {
        const callbacks = [...frames.values()]; frames.clear()
        callbacks.forEach(callback => callback(performance.now() + pass * 16))
      }
      await vi.runOnlyPendingTimersAsync()
    })
  } finally { vi.useRealTimers() }
  // 独立页面共用业务存储，不共用 document 的模态隔离与 Portal 容器。
  expect(other.container.closest('[inert]')).toBeNull()
  fireEvent.click(more)
  fireEvent.click(within(otherPage.body).getByRole('menuitem', { name: '多选取消申请' }))
  fireEvent.click(within(other.container).getByRole('checkbox', { name: '选择取消申请：合成检验项目2' }))
  expect(dialog.textContent).not.toContain('合成检验项目2')
  await user.click(within(dialog).getByRole('button', { name: '确认取消申请' }))
  expect(await within(dialog).findByText('申请内容、状态或所选清单已变化；请返回逐项重新核对，本次未发送。')).toBeDefined()
  expect(s.posts).toHaveLength(0); first.unmount(); other.unmount()
})

it('患者切走后的迟到成功只结算原回执，不发送余项或污染新患者选择', async () => {
  const s = fixture(2, { holdResponse: 1 }), user = userEvent.setup(), first = s.mount(); await selectAll(user); await confirm(user)
  await waitFor(() => expect(s.posts).toHaveLength(1)); first.unmount()
  const otherStay = { ...admission, id: 'admission-2', patientId: 'patient-2' }
  s.update(inpatientInvestigationsSchema.parse({ admissionId: otherStay.id, laboratoryRequests: [makeRequest(3)], imagingRequests: [], sent: [] })); s.mount(session, otherStay)
  s.releaseResponse(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(s.posts).toHaveLength(1)
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('region', { name: '取消申请逐项结果' })).toBeNull()
})

it('同住院两项独立保留大整数 FHIR 版本，不跨患者或跨就诊发送', async () => {
  const s = fixture(), user = userEvent.setup()
  s.update({ ...s.read(), laboratoryRequests: s.read().laboratoryRequests.map(item => ({ ...item, taskVersion: '9007199254740993', serviceRequestVersion: '9007199254740995' })) }); s.mount(); await selectAll(user); await confirm(user)
  await waitFor(() => expect(s.posts).toHaveLength(2))
  expect(s.posts.map(post => post.input.taskVersion)).toEqual(['9007199254740993', '9007199254740993'])
  expect(s.posts.every(post => post.path.includes('/admissions/admission-1/'))).toBe(true)
  expect(s.read().laboratoryRequests.map(item => item.taskVersion)).toEqual(['9007199254740994', '9007199254740994'])
})

it.each([false, true])('W3-12 住院行内与批量取消／重试均不能被助手激活（重试=%s）', async retry => {
  const state = fixture(2), user = userEvent.setup()
  if (retry) state.update({ ...state.read(), laboratoryRequests: state.read().laboratoryRequests.map(item => ({ ...item, status: 'generation-failed', generationError: { code: 'PROVIDER_UNAVAILABLE', message: '暂不可用' } })) })
  state.mount()
  const inline = (await screen.findAllByRole('button', { name: retry ? '重试' : '取消申请' }))[0]!
  bridge.setConfirmPolicy('allow')
  const inlineRef = bridge.snapshot().find(entry => elementOf(entry.ref) === inline)?.ref
  expect(inlineRef).toBeDefined()
  expect((await bridge.act({ steps: [{ ref: inlineRef!, action: 'press' }] })).result.ok).toBe(false)
  expect(inline.getAttribute('data-agent-highlight')).toBe('true')
  expect(screen.queryByRole('dialog')).toBeNull()
  await selectAll(user, retry ? 'retry' : 'cancel')
  const bulk = screen.getByRole('button', { name: retry ? '集中重新生成' : '集中取消申请' })
  expect((await bridge.act({ steps: [{ ref: bulk.textContent!, action: 'press' }] })).result.ok).toBe(false)
  expect(state.posts).toEqual([])
  const dialog = await openConfirmation(user, retry ? 'retry' : 'cancel')
  const confirmButton = within(dialog).getByRole('button', { name: retry ? '确认重新生成' : '确认取消申请' })
  expect((await bridge.act({ steps: [{ ref: confirmButton.textContent!, action: 'press' }] })).result.ok).toBe(false)
  expect(state.posts).toEqual([])
  await user.click(confirmButton)
  await waitFor(() => expect(state.posts).toHaveLength(2))
})

it('执行中第二项状态变化时不发送该项并显示明确变更提示，非在院态隐藏更多多选入口', async () => {
  const s = fixture(2)
  const user = userEvent.setup()
  // 当第一项成功提交后，外部把第二项改为 accepted（触发执行前复检的 INVESTIGATION_REVIEW_CHANGED）
  const baseRead = s.read
  let mutatedSecond = false
  const originalFetch = globalThis.fetch
  const firstMount = s.mount()
  await selectAll(user)
  const dialog = await openConfirmation(user)
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await originalFetch(input, init)
    if (init?.method === 'POST' && !mutatedSecond) {
      mutatedSecond = true
      const current = baseRead()
      s.update({
        ...current,
        laboratoryRequests: current.laboratoryRequests.map((item, idx) => idx === 1 ? { ...item, status: 'accepted' } : item),
      })
    }
    return response
  })
  await user.click(within(dialog).getByRole('button', { name: '确认取消申请' }))
  const outcomes = await screen.findByRole('region', { name: '取消申请逐项结果' })
  await waitFor(() => expect(outcomes.textContent).toContain('申请内容或状态已变化'))
  expect(outcomes.textContent).toContain('合成检验项目1：申请已取消')
  expect(outcomes.textContent).toContain('合成检验项目2：申请内容或状态已变化')
  expect(s.posts).toHaveLength(1)
  firstMount.unmount()

  // 非在院态（discharge-pending）即使存在 2 项未出结果记录也不显示可点击的「更多」多选入口
  const discharging = fixture(2)
  discharging.mount(session, { ...admission, status: 'discharge-pending' })
  expect(await screen.findByText('合成检验项目1')).toBeDefined()
  expect(screen.queryByRole('button', { name: '更多' })).toBeNull()
})

it('重试入口按 0/1/2 项可重试记录显隐，不足 2 项不提供多选失败重试', async () => {
  const user = userEvent.setup()
  for (const failedCount of [0, 1, 2]) {
    const s = fixture(2)
    s.update({
      ...s.read(),
      laboratoryRequests: s.read().laboratoryRequests.map((item, idx) => idx < failedCount
        ? { ...item, status: 'generation-failed', generationError: { code: 'PROVIDER_UNAVAILABLE', message: '暂不可用' } }
        : { ...item, status: 'accepted' }),
    })
    const view = s.mount()
    expect(await screen.findByText('合成检验项目1')).toBeDefined()
    if (failedCount < 2) {
      expect(screen.queryByRole('button', { name: '更多' })).toBeNull()
    } else {
      await user.click(screen.getByRole('button', { name: '更多' }))
      expect(await screen.findByRole('menuitem', { name: '多选失败重试' })).toBeDefined()
    }
    view.unmount()
  }
})
