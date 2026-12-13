// @vitest-environment jsdom
import '../../shell/workspace-catalogs.ts'
import { clinmeshUiAgentBridge as bridge } from '../../shell/ui-agent-bridge.ts'
import { doctorCaseDetailSchema, imagingRequestSchema, pathologyRequestSchema, type SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getDoctorCase, signOut } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ImagingPage, useImagingViewState } from '../outpatient/imaging-page.tsx'
import { OutpatientTestChangesetProvider } from '../outpatient/outpatient-changeset.test-support.tsx'
import { PathologyPage } from '../outpatient/pathology-page.tsx'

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
function Harness({ pathology = false, boundSession = session, locale = 'zh-CN' }: { pathology?: boolean; boundSession?: SessionContext; locale?: WorkspaceLocale }) {
  const detail = useQuery({ queryKey: ['doctor-case', 'case-1'], queryFn: () => getDoctorCase('case-1') })
  const view = useImagingViewState('case-1')
  if (!detail.data) return null
  const props = { actions: { canCorrect: false, onChanged: () => detail.refetch(), view }, caseId: detail.data.caseId, elementId: 'imaging',
    encounter: detail.data.encounter, locale, readOnly: detail.data.encounter.status !== 'in-progress', state: detail.data.imagingRequests,
    actionContext: { session: boundSession, caseId: detail.data.caseId, patientId: detail.data.patient.id, encounterId: detail.data.encounter.id, patientName: detail.data.patient.name, onChanged: () => detail.refetch() } }
  return pathology ? <PathologyPage {...props} state={detail.data.pathologyRequests} /> : <ImagingPage {...props} />
}
function mount(pathology = false, boundSession = session, locale: WorkspaceLocale = 'zh-CN') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return { ...render(<QueryClientProvider client={client}><OutpatientTestChangesetProvider subjectId="case-1"><Harness pathology={pathology} boundSession={boundSession} locale={locale} /></OutpatientTestChangesetProvider></QueryClientProvider>),
    refresh: () => client.invalidateQueries({ queryKey: ['doctor-case', 'case-1'] }) }
}
async function enterSelection(user: ReturnType<typeof userEvent.setup>, action: 'cancel' | 'retry' = 'cancel') {
  const label = action === 'cancel' ? '取消' : '重试'
  if (screen.queryAllByRole('checkbox', { name: new RegExp(`^选择${label}：`) }).length) return
  await user.click(await screen.findByRole('button', { name: /^(更多|More)$/ }))
  await user.click(screen.getByRole('menuitem', { name: action === 'cancel' ? /^(多选取消|Select cancellations)$/ : /^(多选重试|Select retries)$/ }))
}

beforeEach(() => {
  sessionStorage.clear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

it.each([0, 1, 2, 3])('取消默认行内且仅两项以上可处理时从更多进入多选（%i 项）', async count => {
  const api = server(false, count), user = userEvent.setup()
  mount()
  await screen.findByRole('button', { name: '添加放射检查' })
  const list = screen.queryByRole('region', { name: '申请列表' })
  if (count === 0) {
    expect(list).toBeNull()
    expect(screen.queryByRole('button', { name: '更多' })).toBeNull()
    return
  }
  if (list === null) throw new Error('Expected a request list')
  expect(list).not.toBeNull()
  expect(within(list!).queryAllByRole('checkbox')).toHaveLength(0)
  expect(within(list).queryByRole('button', { name: '集中取消申请' })).toBeNull()
  expect(within(list).queryByRole('group', { name: '取消申请操作条' })).toBeNull()
  expect(within(list).queryAllByRole('button', { name: /^取消：/ })).toHaveLength(count)
  const more = within(list).queryByRole('button', { name: '更多' })
  if (count < 2) expect(more).toBeNull()
  else {
    await user.click(more!)
    await user.click(screen.getByRole('menuitem', { name: '多选取消' }))
    expect(within(list).queryByRole('group', { name: '取消申请操作条' })).toBeNull()
    await user.click(within(list).getByRole('checkbox', { name: '选择取消：合成胸片1' }))
    expect(within(list).getByRole('group', { name: '取消申请操作条' })).toBeTruthy()
  }
  expect(api.posts).toEqual([])
})

it.each([false, true])('行内操作达到20项上限时保留原稿并提示，可移除后继续（重试=%s）', async retry => {
  const api = server(false, 21, retry), user = userEvent.setup()
  mount()
  await enterSelection(user, retry ? 'retry' : 'cancel')
  await user.click(screen.getByRole('button', { name: retry ? '全选本页可重试申请' : '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '下一页申请' }))
  await user.click(screen.getByRole('button', { name: retry ? '全选本页可重试申请' : '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '下一页申请' }))
  await user.click(screen.getByRole('button', { name: '退出多选' }))
  const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-investigation-actions:'))!
  const original = sessionStorage.getItem(key)
  const action = retry ? '重试' : '取消'
  const inline = screen.getByRole('button', { name: `${action}：合成胸片21` })
  const write = vi.spyOn(Storage.prototype, 'setItem')
  await user.click(inline)
  expect(screen.getByRole('status').textContent).toBe('最多保留20项，请先移除不需要的项目')
  expect(write).not.toHaveBeenCalled()
  expect(sessionStorage.getItem(key)).toBe(original)
  expect(inline).toHaveProperty('disabled', false)
  expect(screen.getByRole('button', { name: '更多' })).toHaveProperty('disabled', false)
  expect(screen.queryByText('待处理清单存储不可用')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.posts).toEqual([])
  await enterSelection(user, retry ? 'retry' : 'cancel')
  await user.click(screen.getByRole('button', { name: `移除${action}：合成胸片1` }))
  await user.click(screen.getByRole('button', { name: '退出多选' }))
  await user.click(screen.getByRole('button', { name: `${action}：合成胸片21` }))
  expect(screen.getByRole('dialog', { name: retry ? '集中重试申请核对' : '集中取消申请核对' })).toBeTruthy()
  expect(api.posts).toEqual([])
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: '上一页申请' }))
  await user.click(screen.getByRole('button', { name: `${action}：合成胸片11` }))
  const preview = screen.getByRole('dialog', { name: retry ? '集中重试申请核对' : '集中取消申请核对' })
  expect(within(preview).getAllByRole('article')).toHaveLength(1)
  expect(preview.textContent).toContain('合成胸片11')
  expect(screen.queryByText('待处理清单存储不可用')).toBeNull()
  expect(api.posts).toEqual([])
})

it('行内取消遇到存储读取故障时原位阻写并保持可恢复，不抛出界面异常', async () => {
  const api = server(false, 1), user = userEvent.setup()
  mount()
  const button = await screen.findByRole('button', { name: '取消：合成胸片1' })
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Synthetic storage failure') })
  await user.click(button)
  await screen.findAllByText('待处理清单存储不可用')
  expect(api.posts).toEqual([])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('意图落盘后发送前转为只读，未发送项保留输入并解除原意图，可明确丢弃', async () => {
  const api = server(), original = mount(), user = userEvent.setup()
  await screen.findByRole('button', { name: '添加放射检查' })
  let held = false, release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  api.controls.beforeAuth = async () => {
    if (Object.keys(sessionStorage).some(key => key.startsWith('clinmesh.outpatient-investigation-actions:') && sessionStorage.getItem(key)?.includes('"intent":{'))) {
      held = true; await gate
    }
  }
  await enterSelection(user)
  await user.click(await screen.findByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  const cancelConfirmBtn = within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' })
  expect(cancelConfirmBtn.getAttribute('data-agent-confirm')).toBe('确认取消申请')
  await user.click(cancelConfirmBtn)
  await waitFor(() => expect(held).toBe(true))
  await act(async () => {
    api.update({ ...api.facts(), encounter: { ...api.facts().encounter, status: 'completed' } })
    await original.refresh()
  })
  await waitFor(() => expect(screen.queryByRole('button', { name: '添加放射检查' })).toBeNull())
  release()
  await waitFor(() => expect(screen.getByRole('button', { name: '丢弃取消清单' })).toHaveProperty('disabled', false))
  expect(api.posts).toEqual([])
  expect(api.receiptKeys).toEqual([])
  expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull()
  expect(within(screen.getByRole('region', { name: '取消申请完整待处理清单' })).getAllByRole('checkbox')).toHaveLength(3)
  await user.click(screen.getByRole('button', { name: '丢弃取消清单' }))
  await user.click(within(screen.getByRole('dialog', { name: '确认丢弃待处理清单' })).getByRole('button', { name: '确认丢弃' }))
  expect(Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.outpatient-investigation-actions:'))).toEqual([])
})

it.each(['正常恢复', '坏稿遮蔽', '只读回执', '只读缺失回执', '恢复时变只读'] as const)('退出后仅保留未知原取消，原键恢复：%s', async mode => {
  const api = server(), user = userEvent.setup(), original = mount()
  await enterSelection(user)
  await user.click(await screen.findByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  await user.click(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原取消' })).toHaveProperty('disabled', false))
  if (mode === '坏稿遮蔽') {
    original.unmount()
    const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-investigation-actions:'))!
    const raw = sessionStorage.getItem(key)!, blocker = 'clinmesh.outpatient-investigation-actions:v1:synthetic-broken-sibling'
    sessionStorage.removeItem(key); sessionStorage.setItem(blocker, '{'); sessionStorage.setItem(key, raw)
    await act(async () => { await signOut() })
    mount()
    await screen.findAllByText('待处理清单存储不可用')
    await user.click(screen.getByRole('button', { name: '丢弃取消清单' }))
    await user.click(within(screen.getByRole('dialog', { name: '确认丢弃待处理清单' })).getByRole('button', { name: '确认丢弃' }))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(sessionStorage.getItem(blocker)).toBe('{')
    expect(api.posts).toHaveLength(2)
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
  const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-investigation-actions:'))!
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
    await waitFor(() => expect(screen.queryByRole('button', { name: '添加放射检查' })).toBeNull())
    release()
    await waitFor(() => expect(recovery).toHaveProperty('disabled', false))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(api.posts).toHaveLength(2)
    expect(api.receiptKeys).toEqual([api.posts[1]!.key])
    return
  }
  if (mode === '只读缺失回执') {
    await waitFor(() => expect(api.receiptKeys).toEqual([api.posts[1]!.key]))
    await waitFor(() => expect(recovery).toHaveProperty('disabled', false))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(api.posts).toHaveLength(2)
    expect(screen.queryByRole('button', { name: '集中取消申请' })).toBeNull()
    return
  }
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(api.receiptKeys).toEqual([api.posts[1]!.key])
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2'])
  expect(screen.queryByRole('checkbox', { name: '选择取消：合成胸片3' })?.getAttribute('aria-checked')).not.toBe('true')
})

it('切换英文后以英文核对和恢复原取消，持久化的未知及成功结果文案同步翻译', async () => {
  const api = server(), user = userEvent.setup()
  api.update({ ...api.facts(), patient: { ...api.facts().patient, name: 'Synthetic Patient' },
    imagingRequests: { ...api.facts().imagingRequests, requests: api.facts().imagingRequests!.requests.map((request, index) => ({ ...request,
      service: { ...request.service, name: `Synthetic imaging ${index + 1}` }, indication: 'Synthetic indication',
    })) } })
  // The first attempt saves canonical result messages in the original language.
  const original = mount()
  await enterSelection(user)
  await user.click(await screen.findByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  await user.click(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await screen.findByRole('button', { name: '恢复原取消' })
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原取消' }).hasAttribute('disabled')).toBe(false))
  original.unmount(); mount(false, session, 'en-US')
  const recovery = await screen.findByRole('button', { name: 'Recover original cancellation' })
  const list = screen.getByRole('region', { name: 'Request list' })
  expect(list.textContent).not.toMatch(/\p{Script=Han}/u)
  expect(within(list).getByRole('region', { name: 'Cancellation results' }).textContent).toContain('Succeeded 1/3')
  await user.click(recovery)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Recover original cancellation' })).toBeNull())
  expect(screen.getByRole('region', { name: 'Cancellation results' }).textContent).toContain('Succeeded 2/3')
  expect(api.posts).toHaveLength(2)
  await user.click(screen.getByRole('button', { name: 'Cancel：Synthetic imaging 3' }))
  const preview = screen.getByRole('dialog', { name: 'Review request cancellations' })
  expect(within(preview).getAllByRole('article')).toHaveLength(1)
  expect(preview.textContent).toContain('Reason: no longer needed')
  expect(preview.textContent).toContain('Cancellation does not issue a refund')
  expect(preview.textContent).not.toMatch(/\p{Script=Han}/u)
  await user.click(within(preview).getByRole('button', { name: 'Confirm cancellations' }))
  await waitFor(() => expect(screen.getByRole('region', { name: 'Cancellation results' }).textContent).toContain('Succeeded 1/1'))
  expect(list.textContent).not.toMatch(/\p{Script=Han}/u)
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2', 'request-3'])
  expect(api.receiptKeys).toEqual([api.posts[1]!.key])
})

it.each(['zh-CN', 'en-US'] as const)('申请列表保留待阅计数及全部/待阅/进行中筛选；先筛选后分页全选且跨筛选保留完整选择（%s）', async locale => {
  const api = server(false, 22), user = userEvent.setup(), zh = locale === 'zh-CN'
  api.update({ ...api.facts(), imagingRequests: { ...api.facts().imagingRequests, requests: api.facts().imagingRequests!.requests.map((request, index) => index < 12 ? request : index < 20
    ? { ...request, status: 'generation-failed', generationError: { code: 'PROVIDER_TEMPORARY_FAILURE', message: 'Synthetic failure' } }
    : { ...request, status: 'reported', report: { diagnosticReportId: `synthetic-report-${index}`, diagnosticReportVersion: '1', examinedAt: '2026-06-01T10:00:00+08:00',
      findings: 'Synthetic findings', impression: 'Synthetic impression', issuedAt: '2026-06-01T10:00:00+08:00', revisionNumber: 1, status: 'final', studyId: `synthetic-study-${index}`, technique: 'Synthetic technique' } }) } })
  mount(false, session, locale)
  const list = await screen.findByRole('region', { name: zh ? '申请列表' : 'Request list' })
  expect(list.textContent).toContain(zh ? '共 22 份申请 · 2 份待阅' : '22 requests · 2 unread')
  const filters = within(list).getByRole('group', { name: zh ? '筛选申请' : 'Filter requests' })
  await user.click(within(filters).getByRole('button', { name: zh ? '进行中' : 'In progress' }))
  await enterSelection(user)
  const selectPage = () => within(list).getByRole('button', { name: zh ? '全选本页可取消申请' : 'Select eligible cancellations on this page' })
  await user.click(selectPage())
  const pending = within(list).getByRole('region', { name: zh ? '取消申请完整待处理清单' : 'Pending cancellations' })
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(10)
  await user.click(within(list).getByRole('button', { name: zh ? '下一页申请' : 'Next requests page' }))
  expect(within(list).getAllByRole('checkbox', { name: zh ? /^选择取消：/ : /^Select cancellation: / })).toHaveLength(2)
  await user.click(selectPage())
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(12)
  await user.click(within(filters).getByRole('button', { name: zh ? '待阅' : 'Unread' }))
  const unread = within(list).getAllByRole('checkbox', { name: zh ? /^选择取消：/ : /^Select cancellation: / })
  expect(unread).toHaveLength(2)
  expect(unread.every(item => item.getAttribute('aria-disabled') === 'true')).toBe(true)
  await user.click(selectPage())
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(12)
  await user.click(within(filters).getByRole('button', { name: zh ? '全部' : 'All' }))
  await user.type(within(list).getByRole('textbox', { name: zh ? '搜索申请' : 'Search requests' }), '合成胸片2')
  await user.click(selectPage())
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(13)
  expect(within(pending).getByRole('checkbox', { name: zh ? '待处理取消：合成胸片20' : 'Pending cancellation: 合成胸片20' }).getAttribute('aria-checked')).toBe('true')
  await user.click(within(filters).getByRole('button', { name: zh ? '进行中' : 'In progress' }))
  expect(within(list).getAllByRole('checkbox', { name: zh ? /^选择取消：/ : /^Select cancellation: / })).toHaveLength(1)
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(13)
  expect(api.posts).toHaveLength(0)
})

it('已知现金全额或部分收款仍可临床取消，未知资金阻写，预览明确退款责任另办', async () => {
  const api = server(), user = userEvent.setup()
  api.controls.lossSecond = false
  api.update({ ...api.facts(), imagingRequests: { ...api.facts().imagingRequests, requests: api.facts().imagingRequests!.requests.map((request, index) => ({ ...request,
    billing: { chargeItemId: `charge-${index}`, insuranceFen: 0, paidFen: index === 0 ? 1000 : 500, remainingFen: index === 0 ? 0 : 500,
      price: { currency: 'CNY', effectiveOn: '2026-01-01', id: 'price-synthetic', priceFen: 1000, source: 'synthetic-price', unit: '项', version: 1 },
      quantity: 1, status: index === 0 ? 'paid' : index === 1 ? 'partial' : 'ambiguous' },
  })) } })
  mount()
  await enterSelection(user)
  for (const index of [1, 2]) {
    const checkbox = await screen.findByRole('checkbox', { name: `选择取消：合成胸片${index}` })
    expect(checkbox.getAttribute('aria-disabled')).not.toBe('true')
    await user.click(checkbox)
  }
  expect(screen.getByRole('checkbox', { name: '选择取消：合成胸片3' }).getAttribute('aria-disabled')).toBe('true')
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  const preview = screen.getByRole('dialog', { name: '集中取消申请核对' })
  expect(preview.textContent).toContain('退款须按原交易另行办理')
  await user.click(within(preview).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(screen.getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('成功 2/2'))
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2'])
})

it('每页10项只全选当前页，跨页搜索保留完整20项；超限不丢清单，清空选择与确认丢弃分开', async () => {
  const api = server(false, 21), first = mount(), user = userEvent.setup()
  await enterSelection(user)
  await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' })
  expect(screen.getAllByRole('checkbox', { name: /^选择取消：/ })).toHaveLength(10)
  await user.click(screen.getByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '下一页申请' }))
  await user.click(screen.getByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '下一页申请' }))
  await user.click(screen.getByRole('checkbox', { name: '选择取消：合成胸片21' }))
  expect(screen.getAllByRole('status').map(item => item.textContent).join('')).toContain('最多保留20项')
  expect(within(screen.getByRole('region', { name: '取消申请完整待处理清单' })).getAllByRole('checkbox')).toHaveLength(20)
  await user.type(screen.getByRole('textbox', { name: '搜索申请' }), '不存在')
  expect(within(screen.getByRole('region', { name: '取消申请完整待处理清单' })).getAllByRole('checkbox')).toHaveLength(20)
  await user.click(screen.getByRole('button', { name: '清空取消选择' }))
  expect(within(screen.getByRole('region', { name: '取消申请完整待处理清单' })).getAllByRole('checkbox').every(item => item.getAttribute('aria-checked') === 'false')).toBe(true)
  first.unmount(); mount()
  await enterSelection(user)
  expect(within(await screen.findByRole('region', { name: '取消申请完整待处理清单' })).getAllByRole('checkbox')).toHaveLength(20)
  await user.click(screen.getByRole('button', { name: '丢弃取消清单' }))
  expect(screen.getByRole('region', { name: '取消申请完整待处理清单', hidden: true })).toBeTruthy()
  await user.click(within(screen.getByRole('dialog', { name: '确认丢弃待处理清单' })).getByRole('button', { name: '确认丢弃' }))
  expect(screen.queryByRole('region', { name: '取消申请完整待处理清单' })).toBeNull()
  expect(api.posts).toHaveLength(0)
})

it('响应的原申请投影与Task证明不符时保留原操作并停止后项，恢复只接受匹配原回执', async () => {
  const api = server(), user = userEvent.setup()
  api.controls.wrongProof = true
  mount()
  await enterSelection(user)
  await user.click(await screen.findByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  await user.click(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await screen.findByRole('button', { name: '恢复原取消' })
  await waitFor(() => expect(api.posts.map(item => item.id)).toEqual(['request-1']))
  expect(screen.getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('成功 0/3')
  await user.click(screen.getByRole('button', { name: '恢复原取消' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(api.receiptKeys).toEqual([api.posts[0]!.key])
  expect(screen.getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('成功 1/3')
  expect(api.posts).toHaveLength(1)
})

it('确认后清单持久化失败阻止全部写入，不能把可读的旧清单误当存储已恢复', async () => {
  const api = server(), user = userEvent.setup()
  mount()
  await enterSelection(user)
  await user.click(await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('synthetic quota', 'QuotaExceededError') })
  await user.click(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await screen.findByText('待处理清单存储不可用')
  expect(screen.getByRole('button', { name: '集中取消申请' })).toHaveProperty('disabled', true)
  expect(api.posts).toHaveLength(0)
  write.mockRestore()
  await user.click(screen.getByRole('button', { name: '重新读取清单' }))
  expect(screen.getByRole('button', { name: '集中取消申请' }).hasAttribute('disabled')).toBe(false)
})

it('原回执读取失败保持未知，刷新后仅在明确不存在时以原body和原key重发，不自动续办余项', async () => {
  const api = server(), first = mount(), user = userEvent.setup()
  api.controls.lossSecond = false; api.controls.dropBeforeCommit = true
  await enterSelection(user)
  await user.click(await screen.findByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  await user.click(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await screen.findByRole('button', { name: '恢复原取消' })
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原取消' }).hasAttribute('disabled')).toBe(false))
  api.controls.receiptFailure = true
  await user.click(screen.getByRole('button', { name: '恢复原取消' }))
  await screen.findByText('原结果仍待查明，请再次恢复原操作')
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2'])
  first.unmount(); mount()
  api.controls.receiptFailure = false; api.controls.receiptMissing = true
  await user.click(await screen.findByRole('button', { name: '恢复原取消' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2', 'request-2'])
  expect(api.posts[2]).toEqual(api.posts[1])
  expect(api.receiptKeys).toEqual([api.posts[1]!.key, api.posts[1]!.key])
  expect(api.facts().imagingRequests!.requests.map(item => item.status)).toEqual(['cancelled', 'cancelled', 'issued'])
})

it('最终提交逐项重读当前状态和资金，保留旧核对冲突与服务端确定拒绝，并继续保留独立成功', async () => {
  const api = server(false, 4), user = userEvent.setup()
  api.controls.lossSecond = false; api.controls.reject = ['request-3']
  mount()
  await enterSelection(user)
  await user.click(await screen.findByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  api.update({ ...api.facts(), imagingRequests: { ...api.facts().imagingRequests, requests: api.facts().imagingRequests!.requests.map((request, index) => index === 0
    ? { ...request, status: 'accepted', version: 2, taskVersion: '2' } : index === 1 ? { ...request,
      billing: { chargeItemId: 'charge-2', insuranceFen: 0, paidFen: 0, remainingFen: 1000,
        price: { currency: 'CNY', effectiveOn: '2026-01-01', id: 'price-synthetic', priceFen: 1000, source: 'synthetic-price', unit: '项', version: 1 }, quantity: 1, status: 'ambiguous' },
    } : request) } })
  await user.click(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(screen.getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('成功 1/4'))
  expect(api.posts.map(item => item.id)).toEqual(['request-3', 'request-4'])
  expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull()
  const remaining = screen.getByRole('region', { name: '取消申请完整待处理清单' })
  expect(within(remaining).getAllByRole('checkbox')).toHaveLength(3)
  expect(remaining.textContent).toContain('申请状态、费用或内容已变化')
  expect(screen.getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('当前状态或关联费用不允许办理')
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  expect(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }).hasAttribute('disabled')).toBe(true)
})

it.each([false, true].flatMap(logout => [false, true].map(readOnly => ({ logout, readOnly }))))('损坏门诊取消清单在退出=$logout、只读=$readOnly时可确认丢弃', async ({ logout, readOnly }) => {
  const api = server(), original = mount(), user = userEvent.setup()
  await enterSelection(user)
  await user.click(await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' }))
  original.unmount()
  const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-investigation-actions:'))!
  sessionStorage.setItem(key, '{')
  if (logout) await act(async () => { await signOut() })
  if (readOnly) api.update({ ...api.facts(), encounter: { ...api.facts().encounter, status: 'completed' } })
  mount()
  await screen.findAllByText('待处理清单存储不可用')
  const discard = screen.getByRole('button', { name: '丢弃取消清单' })
  expect(discard).toHaveProperty('disabled', false)
  await user.click(discard)
  expect(sessionStorage.getItem(key)).toBe('{')
  await user.click(within(screen.getByRole('dialog', { name: '确认丢弃待处理清单' })).getByRole('button', { name: '确认丢弃' }))
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
  expect(screen.queryByText('待处理清单存储不可用')).toBeNull()
  if (readOnly) {
    expect(screen.queryByRole('button', { name: '集中取消申请' })).toBeNull()
    expect(api.posts).toEqual([])
    return
  }
  await enterSelection(user)
  await user.click(screen.getByRole('checkbox', { name: '选择取消：合成胸片1' }))
  expect(screen.getByRole('checkbox', { name: '选择取消：合成胸片1' }).getAttribute('aria-checked')).toBe('true')
  expect(api.posts).toEqual([])
})

it.each(['corrupt', 'read-failure'])('清单损坏或不可读时明确阻写且可重新读取，不伪装成空清单（%s）', async mode => {
  const api = server(), first = mount(), user = userEvent.setup()
  await enterSelection(user)
  await user.click(await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' }))
  first.unmount()
  const key = Object.keys(sessionStorage)[0]!, original = sessionStorage.getItem(key)!
  const readFailure = mode === 'read-failure' ? vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('synthetic inaccessible storage') }) : undefined
  if (mode === 'corrupt') sessionStorage.setItem(key, '{')
  mount()
  await screen.findAllByText('待处理清单存储不可用')
  expect(screen.queryByRole('button', { name: '集中取消申请' })).toBeNull()
  expect(screen.getByRole('button', { name: '取消：合成胸片1' })).toHaveProperty('disabled', true)
  expect(api.posts).toHaveLength(0)
  if (readFailure) {
    await user.click(screen.getByRole('button', { name: '丢弃取消清单' }))
    await user.click(within(screen.getByRole('dialog', { name: '确认丢弃待处理清单' })).getByRole('button', { name: '确认丢弃' }))
    await user.keyboard('{Escape}')
    readFailure.mockRestore()
    expect(sessionStorage.getItem(key)).toBe(original)
  }
  readFailure?.mockRestore(); sessionStorage.setItem(key, original)
  for (const button of screen.getAllByRole('button', { name: '重新读取清单' })) await user.click(button)
  await enterSelection(user)
  expect(screen.getByRole('checkbox', { name: '选择取消：合成胸片1' }).getAttribute('aria-checked')).toBe('false')
  await user.click(screen.getByRole('checkbox', { name: '选择取消：合成胸片1' }))
  expect(screen.getByRole('button', { name: '集中取消申请' }).hasAttribute('disabled')).toBe(false)
})

it('完整账号与Actor、患者和就诊隔离清单，切换及返回原上下文均清空多选', async () => {
  const api = server(), first = mount(), user = userEvent.setup()
  await enterSelection(user)
  await user.click(await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' }))
  first.unmount()
  const sessions: SessionContext[] = [
    { ...session, user: { ...session.user, id: 'account-other' } },
    ...[{ actorId: 'actor-other' }, { workspaceId: 'workspace-other' }, { epoch: 'epoch-other' }, { scenarioRunId: 'run-other' },
      { practitionerRoleId: 'role-other' }, { practitionerId: 'practitioner-other' }, { organizationId: 'organization-other' }, { locationId: 'location-other' }]
      .map(actor => ({ ...session, actor: { ...session.actor, ...actor } })),
    { ...session, actor: { ...session.actor, roleCode: 'inpatient-doctor' } },
  ]
  for (const scopedSession of sessions) {
    const other = mount(false, scopedSession)
    await enterSelection(user)
    expect((await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' })).getAttribute('aria-checked')).toBe('false')
    other.unmount()
  }
  const original = api.facts()
  for (const change of [{ patient: { ...original.patient, id: 'patient-other' } }, { caseId: 'case-other' }, { encounter: { ...original.encounter, id: 'encounter-other' } }]) {
    api.update({ ...original, ...change })
    const other = mount()
    await enterSelection(user)
    expect((await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' })).getAttribute('aria-checked')).toBe('false')
    other.unmount()
  }
  api.update(original); mount()
  await enterSelection(user)
  expect((await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' })).getAttribute('aria-checked')).toBe('false')
  expect(api.posts).toHaveLength(0)
})

it('同scope另一挂载新增选择不会扩大已打开核对弹窗的提交集合', async () => {
  const api = server(), first = mount(), user = userEvent.setup()
  await enterSelection(user)
  await user.click(await within(first.container).findByRole('checkbox', { name: '选择取消：合成胸片1' }))
  const second = mount()
  await user.click(await within(second.container).findByRole('button', { name: '更多' }))
  await user.click(screen.getByRole('menuitem', { name: '多选取消' }))
  await user.click(within(first.container).getByRole('button', { name: '集中取消申请' }))
  const preview = screen.getByRole('dialog', { name: '集中取消申请核对' })
  // A second surface can change the shared list while the first surface retains its reviewed set.
  fireEvent.click(await within(second.container).findByRole('checkbox', { name: '选择取消：合成胸片2', hidden: true }))
  expect(within(preview).getAllByRole('article')).toHaveLength(1)
  await user.click(within(preview).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(api.posts.map(item => item.id)).toEqual(['request-1']))
  await waitFor(() => expect(within(first.container).getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('成功 1/1'))
  expect(within(first.container).getByRole('checkbox', { name: '待处理取消：合成胸片2' }).getAttribute('aria-checked')).toBe('true')
})

it('切患者后的迟到成功只结算原清单，停止旧计划；返回原患者保留余项重审', async () => {
  const api = server(), first = mount(), user = userEvent.setup()
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  api.controls.holdFirst = () => held
  await enterSelection(user)
  await user.click(await screen.findByRole('button', { name: '全选本页可取消申请' }))
  await user.click(screen.getByRole('button', { name: '集中取消申请' }))
  await user.click(within(screen.getByRole('dialog', { name: '集中取消申请核对' })).getByRole('button', { name: '确认取消申请' }))
  await waitFor(() => expect(api.facts().imagingRequests!.requests[0]!.status).toBe('cancelled'))
  const original = api.facts()
  first.unmount()
  api.update({ ...facts(), caseId: 'case-other', patient: { ...facts().patient, id: 'patient-other', name: '合成另一患者' }, encounter: { ...facts().encounter, id: 'encounter-other' } })
  const other = mount()
  await enterSelection(user)
  expect((await screen.findByRole('checkbox', { name: '选择取消：合成胸片1' })).getAttribute('aria-checked')).toBe('false')
  release()
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原取消' })).toBeNull())
  expect(screen.queryByRole('region', { name: '取消申请逐项结果' })).toBeNull()
  other.unmount(); api.update(original); mount()
  await enterSelection(user)
  await waitFor(() => expect(screen.getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('成功 1/3'))
  expect(screen.getByRole('region', { name: '取消申请完整待处理清单' }).textContent).toContain('合成胸片2')
  expect(api.posts.map(item => item.id)).toEqual(['request-1'])
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each([{ pathology: false, retry: false }, { pathology: true, retry: false }, { pathology: false, retry: true }, { pathology: true, retry: true }])('放射/病理同类申请部分成功、未知停止、刷新原回执恢复，余项重审（%j）', async ({ pathology, retry }) => {
  const api = server(pathology, 3, retry), first = mount(pathology), user = userEvent.setup(), label = retry ? '重试' : '取消'
  await enterSelection(user, retry ? 'retry' : 'cancel')
  for (const index of [1, 2, 3]) await user.click(await screen.findByRole('checkbox', { name: `选择${label}：合成${pathology ? '会诊' : '胸片'}${index}` }))
  await user.click(screen.getByRole('button', { name: `集中${label}申请` }))
  const preview = screen.getByRole('dialog', { name: `集中${label}申请核对` })
  expect(within(preview).getAllByRole('article')).toHaveLength(3)
  expect(preview.textContent).toContain(retry ? '未出结果' : '不再需要')
  if (!retry) expect(preview.textContent).toContain('取消不等于退款')
  await user.click(within(preview).getByRole('button', { name: `确认${label}申请` }))
  await screen.findByRole('button', { name: `恢复原${label}` })
  await waitFor(() => expect(screen.getByRole('button', { name: `恢复原${label}` }).hasAttribute('disabled')).toBe(false))
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2'])
  first.unmount()
  mount(pathology)
  await user.click(await screen.findByRole('button', { name: `恢复原${label}` }))
  await waitFor(() => expect(api.receiptKeys).toEqual([api.posts[1]!.key]))
  await waitFor(() => expect(screen.queryByRole('button', { name: `恢复原${label}` })).toBeNull())
  expect(api.posts).toHaveLength(2)
  await user.click(screen.getByRole('button', { name: `${label}：合成${pathology ? '会诊' : '胸片'}3` }))
  const remaining = screen.getByRole('dialog', { name: `集中${label}申请核对` })
  expect(within(remaining).getAllByRole('article')).toHaveLength(1)
  await user.click(within(remaining).getByRole('button', { name: `确认${label}申请` }))
  await waitFor(() => expect((pathology ? api.facts().pathologyRequests!.requests : api.facts().imagingRequests!.requests).every(item => item.status === (retry ? 'in-progress' : 'cancelled'))).toBe(true))
  await waitFor(() => expect(screen.getByRole('region', { name: `${label}申请逐项结果` }).textContent).toContain('成功 1/1'))
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2', 'request-3'])
  expect(new Set(api.posts.map(item => item.key)).size).toBe(3)
})

it.each([false, true])('W3-12 门诊行内与批量取消／重试均不能被助手激活（重试=%s）', async retry => {
  const api = server(false, 2, retry), user = userEvent.setup()
  api.controls.lossSecond = false
  mount()
  const label = retry ? '重试' : '取消'
  const inline = await screen.findByRole('button', { name: `${label}：合成胸片1` })
  bridge.setConfirmPolicy('allow')
  const denied = await bridge.act({ steps: [{ ref: inline.getAttribute('aria-label')!, action: 'press' }] })
  expect(denied.result.ok).toBe(false)
  expect(inline.getAttribute('data-agent-highlight')).toBe('true')
  expect(screen.queryByRole('dialog')).toBeNull()
  await enterSelection(user, retry ? 'retry' : 'cancel')
  await user.click(screen.getByRole('button', { name: `全选本页可${label}申请` }))
  const bulk = screen.getByRole('button', { name: `集中${label}申请` })
  const batch = await bridge.act({ steps: [{ ref: bulk.textContent!, action: 'press' }] })
  expect(batch.result.ok).toBe(false)
  expect(api.posts).toEqual([])
  await user.click(bulk)
  const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: retry ? '确认重试申请' : '确认取消申请' })
  expect((await bridge.act({ steps: [{ ref: confirm.textContent!, action: 'press' }] })).result.ok).toBe(false)
  expect(api.posts).toEqual([])
  await user.click(confirm)
  await waitFor(() => expect(api.posts).toHaveLength(2))
})
