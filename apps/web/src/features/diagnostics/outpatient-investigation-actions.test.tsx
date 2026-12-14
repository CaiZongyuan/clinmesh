// @vitest-environment jsdom
import { doctorCaseDetailSchema, imagingRequestSchema, pathologyRequestSchema, type SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getDoctorCase, signOut } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InvestigationOverview } from '../outpatient/investigation-overview.tsx'

const session: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor', organizationId: 'organization-outpatient', locationId: 'location-outpatient', roleCode: 'outpatient-doctor' },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
}
const service = { id: 'service-imaging', code: 'SYN-DX', name: '合成胸片', version: 1, bodySite: '胸部', department: '放射科', examCode: 'chest-radiograph',
  method: 'X线摄影', modality: 'DX', applicability: '合成病例检查', reportSections: ['technique', 'findings', 'impression'] }
function facts(pathology = false, count = 3, retry = false) {
  const requests = Array.from({ length: count }, (_, offset) => offset + 1).map(index => {
    const common = { id: `request-${index}`, previousReports: [], serviceRequestId: `service-request-${index}`, serviceRequestVersion: '1', status: retry ? 'generation-failed' : 'issued', taskId: `task-${index}`, taskVersion: '1', version: 1,
      ...(retry ? { generationError: { code: 'PROVIDER_TEMPORARY_FAILURE', message: '合成服务暂时失败' } } : {}) }
    return pathology ? pathologyRequestSchema.parse({ ...common, purpose: '合成病例核对',
      sourceProcedure: { code: 'SYN-PROCEDURE', display: '合成既往手术', performedAt: '2025-01-01T08:00:00+08:00', sourceReference: 'urn:uuid:synthetic-procedure' },
      service: { id: 'service-pathology', code: 'SYN-PATH', name: `合成会诊${index}`, version: 1, bodySite: '乳腺', department: '病理科', applicability: '合成病例检查', examCode: 'breast-slide-consultation', specimenType: '合成石蜡切片', stain: 'HE', reportSections: ['specimen', 'microscopy', 'diagnosis', 'immunohistochemistry', 'note'] } })
      : imagingRequestSchema.parse({ ...common, service: { ...service, name: `合成胸片${index}` }, indication: '合成病例核对' })
  })
  return doctorCaseDetailSchema.parse({ registrationNumber: null, allergies: [], caseId: 'case-1', consultation: { turns: [], version: 1 },
    encounter: { id: 'encounter-1', versionId: '1', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成集中办理患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    ...(pathology ? { pathologyRequests: { draftVersion: 0, requests } } : { imagingRequests: { draftVersion: 0, requests } }) })
}
function server(pathology = false, count = 3, retry = false) {
  let current = facts(pathology, count, retry)
  const controls = { lossSecond: true, dropBeforeCommit: false, receiptFailure: false, receiptMissing: false, wrongProof: false, reject: [] as string[], holdFirst: async () => {}, beforeAuth: async () => {} }
  const posts: { key: string; body: unknown; id: string }[] = [], receiptKeys: string[] = []
  const receipts = new Map<string, unknown>()
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/sign-out') return Response.json({})
    if (path === '/api/auth/context') { await controls.beforeAuth(); return Response.json(session) }
    if (path.includes('/command-receipts?')) {
      const key = new URL(path, 'https://example.test').searchParams.get('idempotencyKey')!
      receiptKeys.push(key)
      if (controls.receiptFailure) return Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: '合成回执读取失败' } }, { status: 409 })
      if (controls.receiptMissing) return Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: '合成回执不存在' } }, { status: 404 })
      return Response.json({ operationId: `${pathology ? 'pathology' : 'imaging'}-request.${retry ? 'retry' : 'cancel'}`, idempotencyKey: key, status: 'completed', response: receipts.get(key) })
    }
    if ((path.endsWith('/actions/cancel') || path.endsWith('/actions/retry')) && init?.method === 'POST') {
      const id = path.split('/').at(-3)!, key = new Headers(init.headers).get('idempotency-key')!
      const body = JSON.parse(String(init.body))
      posts.push({ key, body, id })
      if (controls.reject.includes(id)) return Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: '合成费用竞争拒绝' } }, { status: 409 })
      const previous = (pathology ? current.pathologyRequests!.requests : current.imagingRequests!.requests).find(item => item.id === id)!
      expect(body).toEqual(retry ? { expectedVersions: { [`Task/${previous.taskId}`]: '1' }, input: { expectedRequestVersion: 1 } }
        : { expectedVersions: { [`ServiceRequest/${previous.serviceRequestId}`]: '1', [`Task/${previous.taskId}`]: '1' }, input: { expectedRequestVersion: 1, reasonCode: 'no-longer-needed' } })
      if (controls.dropBeforeCommit && id === 'request-2') { controls.dropBeforeCommit = false; throw new TypeError('synthetic request loss before commit') }
      const request = (pathology ? pathologyRequestSchema : imagingRequestSchema).parse({ ...previous, status: retry ? 'in-progress' : 'cancelled', generationError: undefined, version: 2, serviceRequestVersion: retry ? '1' : '2', taskVersion: '2' })
      current = doctorCaseDetailSchema.parse(pathology ? { ...current, pathologyRequests: { ...current.pathologyRequests, requests: current.pathologyRequests!.requests.map(item => item.id === id ? request : item) } }
        : { ...current, imagingRequests: { ...current.imagingRequests, requests: current.imagingRequests!.requests.map(item => item.id === id ? request : item) } })
      const response = { auditId: `audit-${id}`, requestId: `command-${id}`, warnings: [], effects: [
        ...(retry ? [] : [{ kind: 'updated', reference: `ServiceRequest/${previous.serviceRequestId}`, versionId: '2' }]),
        { kind: 'updated', reference: `Task/${previous.taskId}`, versionId: '2' },
      ], data: { request } }
      receipts.set(key, response)
      if (id === 'request-1') await controls.holdFirst()
      if (controls.wrongProof && id === 'request-1') return Response.json({ ...response, data: { request: { ...request, version: 4, taskId: 'unrelated-task', taskVersion: '9' } } })
      if (controls.lossSecond && id === 'request-2') throw new TypeError('synthetic committed response loss')
      return Response.json(response)
    }
    if (path.endsWith('/imaging-services')) return Response.json({ items: [{ available: true, service }] })
    if (path.endsWith('/pathology-services')) return Response.json({ items: [] })
    if (path.includes('/recommendations/')) return Response.json({ caseId: 'case-1', kind: pathology ? 'pathology' : 'imaging', encounterId: 'encounter-1', encounterVersion: '1',
      inputFingerprint: 'a'.repeat(64), status: 'ready', generation: 1, missingInformation: [], stale: false, guidelines: [], caseEvidence: [], items: [] })
    if (path.endsWith('/doctor/cases/case-1')) return Response.json(current)
    throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
  }))
  return { posts, receiptKeys, controls, facts: () => current, update: (value: unknown) => { current = doctorCaseDetailSchema.parse(value) } }
}
function Harness({ boundSession = session, locale = 'zh-CN' }: { boundSession?: SessionContext; locale?: WorkspaceLocale }) {
  const detail = useQuery({ queryKey: ['doctor-case', 'case-1'], queryFn: () => getDoctorCase('case-1') })
  if (!detail.data) return null
  return <InvestigationOverview context={{ session: boundSession, caseId: detail.data.caseId, patientId: detail.data.patient.id, encounterId: detail.data.encounter.id, patientName: detail.data.patient.name, onChanged: () => detail.refetch() }}
    detail={detail.data} locale={locale} onRead={() => undefined} readOnly={detail.data.encounter.status !== 'in-progress'} />
}
function mount(boundSession = session, locale: WorkspaceLocale = 'zh-CN') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return { ...render(<QueryClientProvider client={client}><Harness boundSession={boundSession} locale={locale} /></QueryClientProvider>),
    refresh: () => client.invalidateQueries({ queryKey: ['doctor-case', 'case-1'] }) }
}
async function runInline(user: ReturnType<typeof userEvent.setup>, index: number, { retry = false, pathology = false } = {}) {
  await user.click(await screen.findByRole('button', { name: `${retry ? '重试' : '取消申请'}：合成${pathology ? '会诊' : '胸片'}${index}` }))
  await user.click(within(screen.getByRole('dialog', { name: `${retry ? '重试' : '取消'}申请核对` })).getByRole('button', { name: `确认${retry ? '重试' : '取消'}申请` }))
}
const draftKeys = () => Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.outpatient-investigation-actions:'))
const results = () => screen.getByRole('region', { name: '取消申请结果' }).textContent
const imagingAlert = () => within(screen.getAllByRole('alert').find(alert => alert.textContent?.includes('放射检查'))!)
beforeEach(() => {
  sessionStorage.clear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

it('意图落盘后发送前转为只读，未发送项解除原意图并说明尚未发送', async () => {
  const api = server(), original = mount(), user = userEvent.setup()
  let held = false, release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  api.controls.beforeAuth = async () => {
    if (draftKeys().some(key => sessionStorage.getItem(key)?.includes('"intent":{'))) { held = true; await gate }
  }
  await runInline(user, 1)
  await waitFor(() => expect(held).toBe(true))
  await act(async () => {
    api.update({ ...api.facts(), encounter: { ...api.facts().encounter, status: 'completed' } })
    await original.refresh()
  })
  await waitFor(() => expect(screen.queryByRole('button', { name: '取消申请：合成胸片2' })).toBeNull())
  release()
  await waitFor(() => expect(results()).toContain('当前就诊只读，本项尚未发送。'))
  expect(api.posts).toEqual([])
  expect(api.receiptKeys).toEqual([])
  expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull()
})

it.each(['正常恢复', '坏稿遮蔽', '只读回执', '只读缺失回执', '恢复时变只读'] as const)('退出后仅保留未知原取消，原键恢复：%s', async mode => {
  const api = server(), user = userEvent.setup(), original = mount()
  await runInline(user, 2)
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原取消' })).toHaveProperty('disabled', false))
  expect(screen.getByRole('button', { name: '取消申请：合成胸片1' })).toHaveProperty('disabled', true)
  if (mode === '坏稿遮蔽') {
    original.unmount()
    const key = draftKeys()[0]!
    const raw = sessionStorage.getItem(key)!, blocker = 'clinmesh.outpatient-investigation-actions:v1:synthetic-broken-sibling'
    sessionStorage.removeItem(key); sessionStorage.setItem(blocker, '{'); sessionStorage.setItem(key, raw)
    await act(async () => { await signOut() })
    mount()
    await screen.findAllByText('待处理清单存储不可用')
    await user.click(imagingAlert().getByRole('button', { name: '丢弃取消清单' }))
    await user.click(within(screen.getByRole('dialog', { name: '确认丢弃待处理清单' })).getByRole('button', { name: '确认丢弃' }))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(sessionStorage.getItem(blocker)).toBe('{')
    expect(api.posts).toHaveLength(1)
    return
  }
  await act(async () => { await signOut() })
  if (mode.startsWith('只读')) {
    api.update({ ...api.facts(), encounter: { ...api.facts().encounter, status: 'completed' } })
    api.controls.receiptMissing = mode === '只读缺失回执'
  }
  original.unmount(); const restored = mount()
  const recovery = await screen.findByRole('button', { name: '恢复原取消' })
  expect(recovery).toHaveProperty('disabled', false)
  const key = draftKeys()[0]!
  const raw = sessionStorage.getItem(key)
  let held = false, release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  if (mode === '恢复时变只读') {
    api.controls.receiptMissing = true
    api.controls.beforeAuth = async () => { if (api.receiptKeys.length) { held = true; await gate } }
  }
  await user.click(recovery)
  if (mode === '恢复时变只读') {
    await waitFor(() => expect(held).toBe(true))
    await act(async () => { api.update({ ...api.facts(), encounter: { ...api.facts().encounter, status: 'completed' } }); await restored.refresh() })
    await waitFor(() => expect(screen.queryByRole('button', { name: '取消申请：合成胸片1' })).toBeNull())
    release()
    await waitFor(() => expect(recovery).toHaveProperty('disabled', false))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(api.posts).toHaveLength(1)
    expect(api.receiptKeys).toEqual([api.posts[0]!.key])
    return
  }
  if (mode === '只读缺失回执') {
    await waitFor(() => expect(api.receiptKeys).toEqual([api.posts[0]!.key]))
    await waitFor(() => expect(recovery).toHaveProperty('disabled', false))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(api.posts).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^取消申请：/ })).toBeNull()
    return
  }
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(api.receiptKeys).toEqual([api.posts[0]!.key])
  expect(api.posts.map(item => item.id)).toEqual(['request-2'])
  expect(results()).toContain('合成胸片2：办理成功')
})

it('切换英文后以英文核对和恢复原取消，持久化的未知及成功结果文案同步翻译', async () => {
  const api = server(), user = userEvent.setup()
  api.update({ ...api.facts(), patient: { ...api.facts().patient, name: 'Synthetic Patient' },
    imagingRequests: { ...api.facts().imagingRequests, requests: api.facts().imagingRequests!.requests.map((request, index) => ({ ...request,
      service: { ...request.service, name: `Synthetic imaging ${index + 1}` }, indication: 'Synthetic indication',
    })) } })
  // The first attempt saves canonical result messages in the original language.
  const original = mount()
  await user.click(await screen.findByRole('button', { name: '取消申请：Synthetic imaging 2' }))
  await user.click(within(screen.getByRole('dialog', { name: '取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原取消' }).hasAttribute('disabled')).toBe(false))
  original.unmount(); const english = mount(session, 'en-US')
  const recovery = await screen.findByRole('button', { name: 'Recover original cancellation' })
  expect(english.container.textContent).not.toMatch(/\p{Script=Han}/u)
  await user.click(recovery)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Recover original cancellation' })).toBeNull())
  expect(screen.getByRole('region', { name: 'Cancellation results' }).textContent).toContain('Synthetic imaging 2: Completed successfully')
  await user.click(screen.getByRole('button', { name: 'Cancel request: Synthetic imaging 3' }))
  const preview = screen.getByRole('dialog', { name: 'Review request cancellation' })
  expect(within(preview).getAllByRole('article')).toHaveLength(1)
  expect(preview.textContent).toContain('Reason: no longer needed')
  expect(preview.textContent).toContain('Cancellation does not issue a refund')
  expect(preview.textContent).not.toMatch(/\p{Script=Han}/u)
  await user.click(within(preview).getByRole('button', { name: 'Confirm cancellation' }))
  await waitFor(() => expect(screen.getByRole('region', { name: 'Cancellation results' }).textContent).toContain('Synthetic imaging 3: Completed successfully'))
  expect(english.container.textContent).not.toMatch(/\p{Script=Han}/u)
  expect(api.posts.map(item => item.id)).toEqual(['request-2', 'request-3'])
  expect(api.receiptKeys).toEqual([api.posts[0]!.key])
})

it('已知现金全额或部分收款仍可临床取消，未知资金不提供取消，预览明确退款责任另办', async () => {
  const api = server(), user = userEvent.setup()
  api.controls.lossSecond = false
  api.update({ ...api.facts(), imagingRequests: { ...api.facts().imagingRequests, requests: api.facts().imagingRequests!.requests.map((request, index) => ({ ...request,
    billing: { chargeItemId: `charge-${index}`, insuranceFen: 0, paidFen: index === 0 ? 1000 : 500, remainingFen: index === 0 ? 0 : 500,
      price: { currency: 'CNY', effectiveOn: '2026-01-01', id: 'price-synthetic', priceFen: 1000, source: 'synthetic-price', unit: '项', version: 1 },
      quantity: 1, status: index === 0 ? 'paid' : index === 1 ? 'partial' : 'ambiguous' },
  })) } })
  mount()
  await screen.findByRole('button', { name: '取消申请：合成胸片1' })
  expect(screen.getByRole('button', { name: '取消申请：合成胸片2' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '取消申请：合成胸片3' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '取消申请：合成胸片2' }))
  const preview = screen.getByRole('dialog', { name: '取消申请核对' })
  expect(preview.textContent).toContain('退款须按原交易另行办理')
  await user.click(within(preview).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(results()).toContain('合成胸片2：办理成功'))
  await runInline(user, 1)
  await waitFor(() => expect(results()).toContain('合成胸片1：办理成功'))
  expect(api.posts.map(item => item.id)).toEqual(['request-2', 'request-1'])
})

it('响应的原申请投影与Task证明不符时保留原操作，恢复只接受匹配原回执', async () => {
  const api = server(), user = userEvent.setup()
  api.controls.wrongProof = true
  mount()
  await runInline(user, 1)
  await screen.findByRole('button', { name: '恢复原取消' })
  await waitFor(() => expect(api.posts.map(item => item.id)).toEqual(['request-1']))
  expect(results()).toContain('结果待查明')
  await user.click(screen.getByRole('button', { name: '恢复原取消' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(api.receiptKeys).toEqual([api.posts[0]!.key])
  expect(results()).toContain('合成胸片1：办理成功')
  expect(api.posts).toHaveLength(1)
})

it('确认后清单持久化失败阻止写入，不能把可读的旧清单误当存储已恢复', async () => {
  const api = server(), user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: '取消申请：合成胸片1' }))
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('synthetic quota', 'QuotaExceededError') })
  await user.click(within(screen.getByRole('dialog', { name: '取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await screen.findByText('待处理清单存储不可用')
  expect(screen.getByRole('button', { name: '取消申请：合成胸片1' }).hasAttribute('disabled')).toBe(true)
  expect(api.posts).toHaveLength(0)
  write.mockRestore()
  await user.click(screen.getByRole('button', { name: '重新读取清单' }))
  expect(screen.getByRole('button', { name: '取消申请：合成胸片1' }).hasAttribute('disabled')).toBe(false)
})

it('原回执读取失败保持未知，刷新后仅在明确不存在时以原body和原key重发', async () => {
  const api = server(), first = mount(), user = userEvent.setup()
  api.controls.lossSecond = false; api.controls.dropBeforeCommit = true
  await runInline(user, 2)
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原取消' }).hasAttribute('disabled')).toBe(false))
  api.controls.receiptFailure = true
  await user.click(screen.getByRole('button', { name: '恢复原取消' }))
  await screen.findByText('原结果仍待查明，请再次恢复原操作')
  expect(api.posts.map(item => item.id)).toEqual(['request-2'])
  first.unmount(); mount()
  api.controls.receiptFailure = false; api.controls.receiptMissing = true
  await user.click(await screen.findByRole('button', { name: '恢复原取消' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(api.posts.map(item => item.id)).toEqual(['request-2', 'request-2'])
  expect(api.posts[1]).toEqual(api.posts[0])
  expect(api.receiptKeys).toEqual([api.posts[0]!.key, api.posts[0]!.key])
  expect(api.facts().imagingRequests!.requests.map(item => item.status)).toEqual(['issued', 'cancelled', 'issued'])
})

it('最终提交重读当前状态，核对后已受理的申请不发送，服务端确定拒绝保留原因', async () => {
  const api = server(false, 4), user = userEvent.setup()
  api.controls.lossSecond = false; api.controls.reject = ['request-3']
  mount()
  await user.click(await screen.findByRole('button', { name: '取消申请：合成胸片1' }))
  api.update({ ...api.facts(), imagingRequests: { ...api.facts().imagingRequests, requests: api.facts().imagingRequests!.requests.map((request, index) => index === 0
    ? { ...request, status: 'accepted', version: 2, taskVersion: '2' } : request) } })
  await user.click(within(screen.getByRole('dialog', { name: '取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(results()).toContain('合成胸片1：仅未受理的申请可取消'))
  expect(api.posts).toEqual([])
  await runInline(user, 3)
  await waitFor(() => expect(results()).toContain('合成胸片3：当前状态或关联费用不允许办理'))
  expect(api.posts.map(item => item.id)).toEqual(['request-3'])
  expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull()
})

it.each([false, true].flatMap(logout => [false, true].map(readOnly => ({ logout, readOnly }))))('损坏门诊取消清单在退出=$logout、只读=$readOnly时可确认丢弃', async ({ logout, readOnly }) => {
  const api = server(), original = mount(), user = userEvent.setup()
  api.controls.reject = ['request-1']
  await runInline(user, 1)
  await waitFor(() => expect(results()).toContain('当前状态或关联费用不允许办理'))
  original.unmount()
  const key = draftKeys()[0]!
  sessionStorage.setItem(key, '{')
  if (logout) await act(async () => { await signOut() })
  if (readOnly) api.update({ ...api.facts(), encounter: { ...api.facts().encounter, status: 'completed' } })
  mount()
  await screen.findAllByText('待处理清单存储不可用')
  const discard = imagingAlert().getByRole('button', { name: '丢弃取消清单' })
  expect(discard).toHaveProperty('disabled', false)
  await user.click(discard)
  expect(sessionStorage.getItem(key)).toBe('{')
  await user.click(within(screen.getByRole('dialog', { name: '确认丢弃待处理清单' })).getByRole('button', { name: '确认丢弃' }))
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
  expect(screen.queryByText('待处理清单存储不可用')).toBeNull()
  if (readOnly) expect(screen.queryByRole('button', { name: '取消申请：合成胸片1' })).toBeNull()
  else expect(screen.getByRole('button', { name: '取消申请：合成胸片1' })).toHaveProperty('disabled', false)
  expect(api.posts.map(item => item.id)).toEqual(['request-1'])
})

it.each(['corrupt', 'read-failure'])('清单损坏或不可读时明确阻写且可重新读取，不伪装成空清单（%s）', async mode => {
  const api = server(), first = mount(), user = userEvent.setup()
  api.controls.reject = ['request-1']
  await runInline(user, 1)
  await waitFor(() => expect(results()).toContain('当前状态或关联费用不允许办理'))
  first.unmount()
  const key = draftKeys()[0]!, original = sessionStorage.getItem(key)!
  const readFailure = mode === 'read-failure' ? vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('synthetic inaccessible storage') }) : undefined
  if (mode === 'corrupt') sessionStorage.setItem(key, '{')
  mount()
  await screen.findAllByText('待处理清单存储不可用')
  expect(screen.getByRole('button', { name: '取消申请：合成胸片2' }).hasAttribute('disabled')).toBe(true)
  readFailure?.mockRestore(); sessionStorage.setItem(key, original)
  for (const button of screen.getAllByRole('button', { name: '重新读取清单' })) await user.click(button)
  expect(results()).toContain('当前状态或关联费用不允许办理')
  expect(screen.getByRole('button', { name: '取消申请：合成胸片2' }).hasAttribute('disabled')).toBe(false)
  expect(api.posts).toHaveLength(1)
})

it('完整账号与Actor、患者和就诊隔离结果，返回原上下文恢复', async () => {
  const api = server(), first = mount(), user = userEvent.setup()
  api.controls.reject = ['request-1']
  await runInline(user, 1)
  await waitFor(() => expect(results()).toContain('当前状态或关联费用不允许办理'))
  first.unmount()
  const sessions: SessionContext[] = [
    { ...session, user: { ...session.user, id: 'account-other' } },
    ...[{ actorId: 'actor-other' }, { workspaceId: 'workspace-other' }, { epoch: 'epoch-other' }, { scenarioRunId: 'run-other' },
      { practitionerRoleId: 'role-other' }, { practitionerId: 'practitioner-other' }, { organizationId: 'organization-other' }, { locationId: 'location-other' }]
      .map(actor => ({ ...session, actor: { ...session.actor, ...actor } })),
    { ...session, actor: { ...session.actor, roleCode: 'inpatient-doctor' } },
  ]
  for (const scopedSession of sessions) {
    const other = mount(scopedSession)
    await screen.findByRole('button', { name: '取消申请：合成胸片1' })
    expect(screen.queryByRole('region', { name: '取消申请结果' })).toBeNull()
    other.unmount()
  }
  const original = api.facts()
  for (const change of [{ patient: { ...original.patient, id: 'patient-other' } }, { caseId: 'case-other' }, { encounter: { ...original.encounter, id: 'encounter-other' } }]) {
    api.update({ ...original, ...change })
    const other = mount()
    await screen.findByRole('button', { name: '取消申请：合成胸片1' })
    expect(screen.queryByRole('region', { name: '取消申请结果' })).toBeNull()
    other.unmount()
  }
  api.update(original); mount()
  await waitFor(() => expect(results()).toContain('当前状态或关联费用不允许办理'))
  expect(api.posts).toHaveLength(1)
})

it('切患者后的迟到成功只结算原清单，不把结果带入新患者', async () => {
  const api = server(), first = mount(), user = userEvent.setup()
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  api.controls.holdFirst = () => held
  await runInline(user, 1)
  await waitFor(() => expect(api.facts().imagingRequests!.requests[0]!.status).toBe('cancelled'))
  const original = api.facts()
  first.unmount()
  api.update({ ...facts(), caseId: 'case-other', patient: { ...facts().patient, id: 'patient-other', name: '合成另一患者' }, encounter: { ...facts().encounter, id: 'encounter-other' } })
  mount()
  await screen.findByRole('button', { name: '取消申请：合成胸片1' })
  release()
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(screen.queryByRole('region', { name: '取消申请结果' })).toBeNull()
  cleanup(); api.update(original); mount()
  await waitFor(() => expect(results()).toContain('合成胸片1：办理成功'))
  expect(api.posts.map(item => item.id)).toEqual(['request-1'])
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each([{ pathology: false, retry: false }, { pathology: true, retry: false }, { pathology: false, retry: true }, { pathology: true, retry: true }])('放射/病理行内办理：响应丢失后刷新原回执恢复，再办理下一项（%j）', async ({ pathology, retry }) => {
  const api = server(pathology, 3, retry), first = mount(), user = userEvent.setup(), label = retry ? '重试' : '取消'
  await user.click(await screen.findByRole('button', { name: `${retry ? '重试' : '取消申请'}：合成${pathology ? '会诊' : '胸片'}2` }))
  const preview = screen.getByRole('dialog', { name: `${label}申请核对` })
  expect(within(preview).getAllByRole('article')).toHaveLength(1)
  expect(preview.textContent).toContain(retry ? '未取得结果' : '不再需要')
  if (!retry) expect(preview.textContent).toContain('取消不等于退款')
  await user.click(within(preview).getByRole('button', { name: `确认${label}申请` }))
  await waitFor(() => expect(screen.getByRole('button', { name: `恢复原${label}` }).hasAttribute('disabled')).toBe(false))
  expect(api.posts.map(item => item.id)).toEqual(['request-2'])
  first.unmount()
  mount()
  await user.click(await screen.findByRole('button', { name: `恢复原${label}` }))
  await waitFor(() => expect(api.receiptKeys).toEqual([api.posts[0]!.key]))
  await waitFor(() => expect(screen.queryByRole('button', { name: `恢复原${label}` })).toBeNull())
  await runInline(user, 3, { retry, pathology })
  await waitFor(() => expect(screen.getByRole('region', { name: `${label}申请结果` }).textContent).toContain(`合成${pathology ? '会诊' : '胸片'}3：办理成功`))
  expect((pathology ? api.facts().pathologyRequests!.requests : api.facts().imagingRequests!.requests).map(item => item.status))
    .toEqual(retry ? ['generation-failed', 'in-progress', 'in-progress'] : ['issued', 'cancelled', 'cancelled'])
  expect(api.posts.map(item => item.id)).toEqual(['request-2', 'request-3'])
  expect(new Set(api.posts.map(item => item.key)).size).toBe(2)
})
