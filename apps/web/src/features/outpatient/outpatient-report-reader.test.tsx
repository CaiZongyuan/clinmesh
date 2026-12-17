// @vitest-environment jsdom
import { VisitReportSummary } from './visit-report-summary.tsx'
import { examinationFixture } from './examination.test-support.ts'
import { doctorCaseDetailSchema, type DoctorCaseDetail, type SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getDoctorCase, signOut } from '../../shell/api-client.ts'
import { PluginRegistryProvider } from '../../shell/plugin-registry.tsx'
import '../../shell/workspace-catalogs.ts'
import { OutpatientReportAcknowledgement } from '../diagnostics/outpatient-report-acknowledgement.tsx'
import { loadReportDraft, reportDraftKey, reportRecords, reportScope, reportSnapshot, saveReportDraft, type ReportRow } from '../diagnostics/outpatient-report-reader-store.ts'
import { OutpatientReportReader } from './outpatient-report-reader.tsx'

vi.setConfig({ testTimeout: 15_000 })

const session: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor', organizationId: 'organization-outpatient', locationId: 'location-outpatient', roleCode: 'outpatient-doctor' },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
}
function facts(count = 3): DoctorCaseDetail {
  return doctorCaseDetailSchema.parse({ registrationNumber: null, allergies: [], caseId: 'case-1', consultation: { turns: [], version: 1 },
    encounter: { id: 'encounter-1', versionId: '1', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成报告患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: Array.from({ length: count }, (_, n) => ({
      id: `request-${n + 1}`, catalogItemId: `service-${n + 1}`, indicationCode: 'clinical-evaluation',
      referenceConcept: { id: `reference-${n + 1}`, code: `SYN-${n + 1}`, display: `合成检验${n + 1}`, system: 'urn:synthetic', version: '1', sourceLocator: 'synthetic:test' },
      previousReports: [], serviceRequestId: `service-request-${n + 1}`, serviceRequestVersion: '1', taskId: `task-${n + 1}`, taskVersion: '1', status: 'reported', version: 1,
      report: { conclusion: `合成检验结论${n + 1}`, diagnosticReportId: `report-${n + 1}`, diagnosticReportVersion: '1', issuedAt: '2026-10-10T10:00:00+08:00',
        revisionNumber: 1, specimenId: 'synthetic-specimen', status: 'final', results: [{ code: 'SYN-1', display: '合成指标', interpretation: 'high', observationId: `observation-${n + 1}`,
          referenceRange: { low: 0, high: 10, text: '0–10' }, unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' }, value: 12 }] },
    })) } })
}
function server(count = 3) {
  let current = facts(count)
  const controls = { loseSecond: true, receiptFailure: false, missing: false, wrongProof: false, wrongReceipt: false, available: true, holdBlock: async () => {}, beforeAuth: async () => {}, reject: [] as string[], rejectionStatus: 409 }
  const posts: { id: string; key: string; body: unknown }[] = [], receipts = new Map<string, unknown>(), lookups: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/sign-out') return Response.json({})
    if (path === '/api/auth/context') { await controls.beforeAuth(); return Response.json(session) }
    if (path.endsWith('/doctor/cases/case-1')) return Response.json(current)
    if (path.includes('/imaging-studies/') && path.includes('/blocks/')) { await controls.holdBlock(); return new Response(new Uint8Array(new Int16Array([0, 0]).buffer)) }
    if (path.includes('/imaging-studies/')) return Response.json({ available: controls.available, examCode: 'chest-ct-plain', studyId: 'study-image',
      series: controls.available ? [{ kind: 'frame-stack', modality: 'CT', pixelFormat: 'int16', valueUnit: 'hu',
        frames: [{ blocks: [{ length: 4, rowCount: 1, rowStart: 0 }], columns: 2, pixelSpacingMm: [1, 1], positionMm: 0, rows: 1 }] }] : [] })
    if (path.includes('/command-receipts?')) {
      const key = new URL(path, 'https://synthetic.test').searchParams.get('idempotencyKey')!
      lookups.push(key)
      if (controls.receiptFailure) return Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: 'Synthetic receipt failure' } }, { status: 409 })
      if (controls.missing) return Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: 'Synthetic missing receipt' } }, { status: 404 })
      return Response.json({ operationId: controls.wrongReceipt ? 'imaging-report.acknowledge' : 'laboratory-report.acknowledge', idempotencyKey: key, status: 'completed', response: receipts.get(key) })
    }
    if (path.endsWith('/actions/acknowledge') && init?.method === 'POST') {
      const id = path.split('/').at(-5)!, key = new Headers(init.headers).get('idempotency-key')!, body: unknown = JSON.parse(String(init.body))
      posts.push({ id, key, body })
      if (controls.reject.includes(id)) return Response.json({ error: { code: controls.rejectionStatus === 403 ? 'ROLE_NOT_ALLOWED' : 'WORKFLOW_CONFLICT',
        message: `Unsafe original key ${key}`, ...(controls.rejectionStatus === 409 ? { conflict: { owner: 'laboratory-report', resource: 'DiagnosticReport/report-1', currentStatus: 'superseded', currentVersion: '2', expectedVersion: '1' } } : {}) } }, { status: controls.rejectionStatus })
      if (receipts.has(key)) return Response.json(receipts.get(key))
      const examination = path.includes('/examination-requests/')
      const state = examination ? current.examinationRequests! : current.laboratoryRequests!
      const request = state.requests.find(item => item.id === id)!
      const ack = { id: `ack-${id}`, acknowledgedAt: '2026-10-10T11:00:00+08:00', acknowledgedBy: session.actor.practitionerId }
      current = doctorCaseDetailSchema.parse({ ...current, [examination ? 'examinationRequests' : 'laboratoryRequests']: { ...state, requests: state.requests.map(item => item.id !== id ? item
        : { ...item, version: item.version + 1, status: 'acknowledged', report: { ...item.report, acknowledgement: ack } }) } })
      const response = { auditId: `audit-${id}`, requestId: `command-${id}`, effects: [], warnings: [], data: { acknowledgementId: ack.id, acknowledgedAt: ack.acknowledgedAt,
        acknowledgedBy: ack.acknowledgedBy, diagnosticReportId: request.report!.diagnosticReportId, requestId: id, requestVersion: request.version + 1, status: 'acknowledged' } }
      receipts.set(key, response)
      if (controls.wrongProof) return Response.json({ ...response, data: { ...response.data, requestId: 'other-request' } })
      if (controls.loseSecond && id === 'request-2') throw new TypeError('Synthetic response loss after commit')
      return Response.json(response)
    }
    throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`)
  }))
  return { controls, posts, lookups, get: () => current, update: (value: unknown) => { current = doctorCaseDetailSchema.parse(value) } }
}
function Harness({ boundSession = session, locale = 'zh-CN' as 'zh-CN' | 'en-US', inline = false, ready = true, withChildren = true }: { boundSession?: SessionContext; locale?: 'zh-CN' | 'en-US'; inline?: boolean; ready?: boolean; withChildren?: boolean }) {
  const detail = useQuery({ queryKey: ['doctor-case', 'case-1'], queryFn: () => getDoctorCase('case-1') })
  if (!detail.data) return null
  if (inline) return <>{reportRecords(detail.data, locale).map(record => <OutpatientReportAcknowledgement key={record.request.id} context={{ session: boundSession, caseId: detail.data!.caseId, patientId: detail.data!.patient.id, encounterId: detail.data!.encounter.id, patientName: detail.data!.patient.name, onChanged: () => detail.refetch() }} record={record} ready={ready} locale={locale} readOnly={detail.data!.encounter.status !== 'in-progress'} />)}</>
  if (!withChildren) return <section aria-label="报告工作面"><OutpatientReportReader context={{ session: boundSession, caseId: 'case-1', patientId: detail.data.patient.id, encounterId: detail.data.encounter.id,
    patientName: detail.data.patient.name, onChanged: () => detail.refetch() }} detail={detail.data} locale={locale} readOnly={detail.data.encounter.status !== 'in-progress'} /></section>
  return <section aria-label="报告工作面"><OutpatientReportReader context={{ session: boundSession, caseId: 'case-1', patientId: detail.data.patient.id, encounterId: detail.data.encounter.id,
    patientName: detail.data.patient.name, onChanged: () => detail.refetch() }} detail={detail.data} locale={locale} readOnly={detail.data.encounter.status !== 'in-progress'}>
    {open => <><button onClick={() => open()} type="button">{locale === 'zh-CN' ? '连续阅读报告' : 'Read reports continuously'}</button><button onClick={() => open('laboratory:request-2')} type="button">阅读：合成检验2</button></>}
  </OutpatientReportReader></section>
}
function mount(boundSession = session, locale: 'zh-CN' | 'en-US' = 'zh-CN', inline = false, ready = true, withChildren = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return {
    ...render(
      <QueryClientProvider client={client}>
        <PluginRegistryProvider enabledModules={['imaging-viewer']}>
          <Harness boundSession={boundSession} locale={locale} inline={inline} ready={ready} withChildren={withChildren} />
        </PluginRegistryProvider>
      </QueryClientProvider>,
    ),
    client,
  }
}
async function readAndSelect(user: ReturnType<typeof userEvent.setup>, indices = [1, 2, 3]) {
  for (const n of indices) {
    await user.click(screen.getByRole('button', { name: `打开报告：合成检验${n}` }))
    await user.click(screen.getByRole('checkbox', { name: `选择已阅：合成检验${n}` }))
  }
}
async function confirmSelected(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '核对选中报告' }))
  await user.click(screen.getByRole('button', { name: '确认选中报告已阅' }))
}
beforeEach(() => {
  sessionStorage.clear(); vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => ({ putImageData: () => undefined }) })
  vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('单份报告由人行内一键已阅，持原幂等键恢复丢失响应且无二次确认弹窗', async () => {
  const api = server(1), user = userEvent.setup()
  api.controls.wrongProof = true
  mount(session, 'zh-CN', true)
  const button = await screen.findByRole('button', { name: '确认已阅' })
  expect(button.getAttribute('data-agent-confirm')).toBe('确认已阅')
  await user.click(button)
  await waitFor(() => expect(api.posts).toHaveLength(1))
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原已阅' })).toHaveProperty('disabled', false))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.posts).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: '恢复原已阅' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull())
  expect(api.lookups).toEqual([api.posts[0]!.key])
  expect(api.posts).toHaveLength(1)
  expect(api.get().laboratoryRequests!.requests[0]!.status).toBe('acknowledged')
})

it.each(['zh-CN', 'en-US'] as const)('行内已阅达到20项上限时提示容量且不阻写，移除后可继续（%s）', async locale => {
  const api = server(21), user = userEvent.setup(), detail = api.get(), zh = locale === 'zh-CN'
  const scope = reportScope({ session, caseId: detail.caseId, patientId: detail.patient.id, encounterId: detail.encounter.id, patientName: detail.patient.name, onChanged: () => {} })
  const rows = reportRecords(detail, locale).slice(0, 20).map(record => {
    const snapshot = reportSnapshot(record)
    if (!snapshot) throw new Error('Expected a report snapshot')
    return { revision: crypto.randomUUID(), snapshot, selected: false }
  })
  saveReportDraft({ ...loadReportDraft(scope), rows })
  const key = reportDraftKey(scope), original = sessionStorage.getItem(key), inline = mount(session, locale, true)
  const buttons = await screen.findAllByRole('button', { name: zh ? '确认已阅' : 'Acknowledge report' })
  const write = vi.spyOn(Storage.prototype, 'setItem')
  await user.click(buttons[20]!)
  expect(screen.getByRole('status').textContent).toBe(zh ? '最多保留20项，请先移除不需要的报告' : 'Keep at most 20 items. Remove unwanted reports first.')
  expect(write).not.toHaveBeenCalled()
  expect(sessionStorage.getItem(key)).toBe(original)
  expect(buttons.every(button => !button.hasAttribute('disabled'))).toBe(true)
  expect(screen.queryByText(zh ? '待确认清单存储不可用' : 'Pending-list storage unavailable')).toBeNull()
  expect(api.posts).toEqual([])
  expect(api.lookups).toEqual([])
  inline.unmount()
  const reader = mount(session, locale)
  await user.click(await screen.findByRole('button', { name: zh ? '连续阅读报告' : 'Read reports continuously' }))
  await user.click(screen.getByRole('button', { name: zh ? '移除已阅：合成检验1' : 'Remove acknowledgement: 合成检验1' }))
  expect(loadReportDraft(scope).rows).toHaveLength(19)
  reader.unmount(); mount(session, locale, true)
  await user.click((await screen.findAllByRole('button', { name: zh ? '确认已阅' : 'Acknowledge report' }))[20]!)
  await waitFor(() => expect(api.get().laboratoryRequests!.requests[20]!.status).toBe('acknowledged'))
  await waitFor(() => expect(loadReportDraft(scope).intent).toBeNull())
  expect(api.posts.map(post => post.id)).toEqual(['request-21'])
  expect(loadReportDraft(scope).rows).toEqual(rows.slice(1))
})

it('满额已阅清单中的同类申请可行内更新报告版本并确认，不挤占其他待办', async () => {
  const api = server(20), detail = api.get(), user = userEvent.setup()
  const scope = reportScope({ session, caseId: detail.caseId, patientId: detail.patient.id, encounterId: detail.encounter.id, patientName: detail.patient.name, onChanged: () => {} })
  const rows: ReportRow[] = reportRecords(detail, 'zh-CN').map(record => {
    const snapshot = reportSnapshot(record)
    if (!snapshot) throw new Error('Expected a report snapshot')
    return { revision: crypto.randomUUID(), snapshot: record.request.id === 'request-1' ? { ...snapshot, reportVersion: '0' } : snapshot, selected: false }
  })
  saveReportDraft({ ...loadReportDraft(scope), rows })
  mount(session, 'zh-CN', true)
  await user.click((await screen.findAllByRole('button', { name: '确认已阅' }))[0]!)
  await waitFor(() => expect(api.get().laboratoryRequests!.requests[0]!.status).toBe('acknowledged'))
  await waitFor(() => expect(loadReportDraft(scope).intent).toBeNull())
  expect(api.posts.map(post => post.id)).toEqual(['request-1'])
  expect(api.posts[0]!.body).toEqual({ expectedVersions: { 'DiagnosticReport/report-1': '1' }, input: { expectedRequestVersion: 1 } })
  expect(loadReportDraft(scope).rows).toEqual(rows.slice(1))
  expect(screen.queryByText('最多保留20项，请先移除不需要的报告')).toBeNull()
  expect(screen.queryByText('待确认清单存储不可用')).toBeNull()
})

it('影像或切片尚未显示时，行内已阅保持禁用', async () => {
  const api = server(1)
  mount(session, 'zh-CN', true, false)
  expect(await screen.findByRole('button', { name: '确认已阅' })).toHaveProperty('disabled', true)
  expect(api.posts).toEqual([])
})

it.each([0, 1, 2])('无自定义入口时仅至少两份待阅报告提供连续阅读入口（%i）', async count => {
  server(count)
  mount(session, 'zh-CN', false, true, false)
  await screen.findByRole('region', { name: '报告工作面' })
  if (count >= 2) expect(await screen.findByRole('button', { name: '连续阅读报告' })).toBeTruthy()
  else expect(screen.queryByRole('button', { name: '连续阅读报告' })).toBeNull()
})

it('未选择报告时隐藏零计数，保留实际待确认和已选数量', async () => {
  server(2)
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: '连续阅读报告' }))
  const pending = within(screen.getByRole('region', { name: '报告完整待确认清单' }))
  expect(pending.getByRole('heading', { name: '待确认' })).toBeTruthy()
  expect(pending.queryByText(/0\/20|已选 0/)).toBeNull()
  await readAndSelect(user, [1])
  expect(pending.getByRole('heading', { name: '待确认 1/20 · 已选 1' })).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '清空已阅选择' }))
  expect(pending.getByRole('heading', { name: '待确认 1/20' })).toBeTruthy()
  expect(pending.queryByText(/已选 0/)).toBeNull()
})

it('没有待阅报告时隐藏待阅零计数并保留实际申请数量', async () => {
  const api = server(1)
  const request = api.get().laboratoryRequests!.requests[0]!
  api.update({ ...api.get(), laboratoryRequests: { ...api.get().laboratoryRequests, requests: [{ ...request, status: 'acknowledged', report: {
    ...request.report, acknowledgement: { id: 'ack-1', acknowledgedAt: '2026-10-10T11:00:00+08:00', acknowledgedBy: session.actor.practitionerId },
  } }] } })
  mount(session, 'zh-CN', false, true, false)
  await userEvent.setup().click(await screen.findByRole('button', { name: '查看报告' }))
  const list = within(screen.getByRole('region', { name: '报告列表' }))
  expect(list.getByText('全部申请 1', { exact: true })).toBeTruthy()
  expect(list.queryByText(/待阅 0/)).toBeNull()
})

it('从页面行打开时直接选中该报告，窗口内显示适应证并可选择已阅，页面入口不自动确认', async () => {
  const api = server(), user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: '阅读：合成检验2' }))
  const article = screen.getByRole('article', { name: '当前报告全文' })
  expect(within(article).getByRole('heading', { name: '合成检验2' })).toBeTruthy()
  expect(article.textContent).toContain('适应证：')
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验2' }).getAttribute('aria-disabled')).not.toBe('true')
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-disabled')).toBe('true')
  expect(api.posts).toHaveLength(0)
})

it('ECG与TTE纯文本报告打开后逐项已阅，无影像请求', async () => {
  const api = server(0), user = userEvent.setup(); api.controls.loseSecond = false
  api.update({ ...api.get(), examinationRequests: { draftVersion: 0, requests: [examinationFixture(), examinationFixture(true)] } })
  mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  for (const request of api.get().examinationRequests!.requests) {
    const choice = screen.getByRole('checkbox', { name: `选择已阅：${request.service.name}` })
    expect(choice.getAttribute('aria-disabled')).toBe('true')
    await user.click(screen.getByRole('button', { name: `打开报告：${request.service.name}` }))
    expect(screen.getByRole('article', { name: '当前报告全文' }).textContent).toContain(request.report!.results[0]!.display)
    expect(choice.getAttribute('aria-disabled')).not.toBe('true')
    await user.click(choice)
  }
  await confirmSelected(user)
  await waitFor(() => expect(api.get().examinationRequests!.requests.every(request => request.status === 'acknowledged')).toBe(true))
  expect(api.posts.map(post => post.id)).toEqual(['ecg', 'tte'])
  expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes('imaging-studies'))).toBe(false)
})

it.each(['正常恢复', '坏稿遮蔽', '只读回执', '只读缺失回执', '恢复时变只读'] as const)('退出后仅保留未知原已阅，原键查回执且不恢复未发送的选择：%s', async mode => {
  const api = server(), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await readAndSelect(user, [1, 2, 3])
  await confirmSelected(user)
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原已阅' })).toHaveProperty('disabled', false))
  if (mode === '坏稿遮蔽') {
    original.unmount()
    const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-report-reader:'))!
    const raw = sessionStorage.getItem(key)!, blocker = 'clinmesh.outpatient-report-reader:v1:synthetic-broken-sibling'
    sessionStorage.removeItem(key); sessionStorage.setItem(blocker, '{'); sessionStorage.setItem(key, raw)
    await act(async () => { await signOut() })
    mount(); await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
    await screen.findByText('待确认清单存储不可用')
    await user.click(screen.getByRole('button', { name: '丢弃已阅清单' }))
    await user.click(screen.getByRole('button', { name: '确认丢弃' }))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(sessionStorage.getItem(blocker)).toBe('{')
    expect(api.posts).toHaveLength(2)
    return
  }
  await act(async () => { await signOut() })
  if (mode.startsWith('只读')) {
    api.update({ ...api.get(), encounter: { ...api.get().encounter, status: 'completed' } })
    api.controls.missing = mode === '只读缺失回执'
  }
  original.unmount(); const restored = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  const recovery = screen.getByRole('button', { name: '恢复原已阅' })
  expect(recovery.getAttribute('data-agent-confirm')).toBe('恢复原已阅')
  expect(recovery).toHaveProperty('disabled', false)
  const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-report-reader:'))!, raw = sessionStorage.getItem(key)
  let held = false, release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  if (mode === '恢复时变只读') {
    api.controls.missing = true
    api.controls.beforeAuth = async () => { if (api.lookups.length) { held = true; await gate } }
  }
  await user.click(recovery)
  if (mode === '恢复时变只读') {
    await waitFor(() => expect(held).toBe(true))
    await act(async () => { api.update({ ...api.get(), encounter: { ...api.get().encounter, status: 'completed' } }); await restored.client.invalidateQueries() })
    await screen.findByText('当前就诊只读，可查看报告和查询原回执。')
    release()
    await waitFor(() => expect(recovery).toHaveProperty('disabled', false))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(api.posts).toHaveLength(2)
    expect(api.lookups).toEqual([api.posts[1]!.key])
    return
  }
  if (mode === '只读缺失回执') {
    await waitFor(() => expect(api.lookups).toEqual([api.posts[1]!.key]))
    await waitFor(() => expect(recovery).toHaveProperty('disabled', false))
    expect(sessionStorage.getItem(key)).toBe(raw)
    expect(api.posts).toHaveLength(2)
    expect(screen.getByRole('button', { name: '核对选中报告' })).toHaveProperty('disabled', true)
    return
  }
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull())
  expect(api.lookups).toEqual([api.posts[1]!.key])
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2'])
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验3' }).getAttribute('aria-checked')).toBe('false')
})

it('意图落盘后发送前转只读，明确未发的已阅解除意图并保留输入', async () => {
  const api = server(), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user)
  let held = false, release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  api.controls.beforeAuth = async () => {
    if (Object.keys(sessionStorage).some(key => key.startsWith('clinmesh.outpatient-report-reader:') && sessionStorage.getItem(key)?.includes('"intent":{'))) {
      held = true; await gate
    }
  }
  await confirmSelected(user)
  await waitFor(() => expect(held).toBe(true))
  await act(async () => { api.update({ ...api.get(), encounter: { ...api.get().encounter, status: 'completed' } }); await original.client.invalidateQueries() })
  await screen.findByText('当前就诊只读，可查看报告和查询原回执。')
  release()
  await waitFor(() => expect(screen.getByRole('button', { name: '丢弃已阅清单' })).toHaveProperty('disabled', false))
  expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull()
  expect(within(screen.getByRole('region', { name: '报告完整待确认清单' })).getAllByRole('checkbox')).toHaveLength(3)
  expect(api.posts).toEqual([])
  expect(api.lookups).toEqual([])
  await user.click(screen.getByRole('button', { name: '丢弃已阅清单' })); await user.click(screen.getByRole('button', { name: '确认丢弃' }))
  expect(Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.outpatient-report-reader:'))).toEqual([])
})

it('发送前卸载并退出仍保留原意图，不重新写回未发送的选择', async () => {
  const api = server(), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user)
  let held = false, release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  api.controls.beforeAuth = async () => {
    if (Object.keys(sessionStorage).some(key => key.startsWith('clinmesh.outpatient-report-reader:') && sessionStorage.getItem(key)?.includes('"intent":{'))) {
      held = true; await gate
    }
  }
  await confirmSelected(user); await waitFor(() => expect(held).toBe(true))
  const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-report-reader:'))!
  const raw = sessionStorage.getItem(key)!, originalKey: unknown = JSON.parse(raw).intent.key
  original.unmount(); await act(async () => { await signOut() })
  const retained = sessionStorage.getItem(key)
  release(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  const recovery = await screen.findByRole('button', { name: '恢复原已阅' })
  await waitFor(() => expect(recovery).toHaveProperty('disabled', false))
  const current = JSON.parse(sessionStorage.getItem(key)!), retainedDraft = JSON.parse(retained!)
  expect(current.intent).toEqual(retainedDraft.intent)
  expect(current.rows).toEqual(retainedDraft.rows)
  expect(screen.getByRole('region', { name: '报告完整待确认清单' }).textContent).toContain('待确认 1/20')
  expect(api.posts).toEqual([])
  api.controls.missing = true; api.controls.loseSecond = false
  await user.click(recovery)
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull())
  expect(api.posts.map(item => item.key)).toEqual([originalKey])
  expect(api.lookups).toEqual([originalKey])
  const pending = within(screen.getByRole('region', { name: '报告完整待确认清单' }))
  expect(pending.getByRole('heading', { name: '待确认' })).toBeTruthy()
  expect(pending.queryAllByRole('checkbox')).toHaveLength(0)
  expect(pending.queryByText(/0\/20|已选 0/)).toBeNull()
})

it.each([false, true])('损坏已阅私稿可明确丢弃且没有业务写入，退出后=%s', async logout => {
  const api = server(1), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user, [1])
  const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-report-reader:'))!
  sessionStorage.setItem(key, '{'); original.unmount()
  if (logout) await act(async () => { await signOut() })
  api.update({ ...api.get(), encounter: { ...api.get().encounter, status: 'completed' } })
  mount(); await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await screen.findByText('待确认清单存储不可用')
  expect(sessionStorage.getItem(key)).toBe('{')
  const discard = screen.getByRole('button', { name: '丢弃已阅清单' })
  expect(discard).toHaveProperty('disabled', false)
  await user.click(discard); await user.click(screen.getByRole('button', { name: '确认丢弃' }))
  await waitFor(() => expect(screen.queryByText('待确认清单存储不可用')).toBeNull())
  expect(sessionStorage.getItem(key)).toBeNull()
  expect(api.posts).toHaveLength(0)
  expect(api.lookups).toHaveLength(0)
})

it('明确丢弃时原文读取失败仍保留输入，存储恢复后可重新读取', async () => {
  const api = server(1), user = userEvent.setup()
  mount(); await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user, [1])
  const key = Object.keys(sessionStorage).find(key => key.startsWith('clinmesh.outpatient-report-reader:'))!, raw = sessionStorage.getItem(key)
  await user.click(screen.getByRole('button', { name: '丢弃已阅清单' }))
  const getItem = Storage.prototype.getItem
  const failure = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, item: string) {
    if (this === sessionStorage && item === key) throw new Error('Synthetic read failure')
    return getItem.call(this, item)
  })
  await user.click(screen.getByRole('button', { name: '确认丢弃' }))
  expect(getItem.call(sessionStorage, key)).toBe(raw)
  await screen.findByText('待确认清单存储不可用')
  failure.mockRestore()
  await user.click(screen.getByRole('button', { name: '重新读取清单' }))
  await waitFor(() => expect(screen.queryByText('待确认清单存储不可用')).toBeNull())
  expect(screen.getByRole('region', { name: '报告完整待确认清单' }).textContent).toContain('待确认 1/20')
  expect(api.posts).toHaveLength(0)
})

it('同窗口实际阅读后才可选择；第二项提交后丢响应停止第三项，刷新恢复原回执后余项必须重读再确认', async () => {
  const api = server(), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  const reader = screen.getByRole('dialog', { name: '报告阅读与已阅确认' })
  for (const checkbox of within(reader).getAllByRole('checkbox', { name: /^选择已阅：/ })) expect(checkbox.getAttribute('aria-disabled')).toBe('true')
  for (const n of [1, 2, 3]) {
    await user.click(within(reader).getByRole('button', { name: `打开报告：合成检验${n}` }))
    expect(within(reader).getByText(`合成检验结论${n}`)).toBeTruthy()
    await user.click(within(reader).getByRole('checkbox', { name: `选择已阅：合成检验${n}` }))
  }
  expect(api.posts).toHaveLength(0)
  await user.click(within(reader).getByRole('button', { name: '核对选中报告' }))
  await user.click(screen.getByRole('button', { name: '确认选中报告已阅' }))
  await screen.findByRole('button', { name: '恢复原已阅' })
  await waitFor(() => expect(api.posts).toHaveLength(2))
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复原已阅' }).hasAttribute('disabled')).toBe(false))
  original.unmount(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await user.click(screen.getByRole('button', { name: '恢复原已阅' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull())
  expect(api.posts).toHaveLength(2)
  expect(api.lookups).toEqual([api.posts[1]!.key])
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true)
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验3' }))
  await user.click(screen.getByRole('button', { name: '核对选中报告' }))
  await user.click(screen.getByRole('button', { name: '确认选中报告已阅' }))
  await waitFor(() => expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).toContain('成功 1/1'))
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2', 'request-3'])
  expect(new Set(api.posts.map(item => item.key)).size).toBe(3)
})

it('未知结果恢复后留在同一窗口也须重新打开余项；点击原来停留的报告能重新取得本轮资格', async () => {
  const api = server(), user = userEvent.setup(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  for (const n of [1, 2, 3]) {
    await user.click(screen.getByRole('button', { name: `打开报告：合成检验${n}` }))
    await user.click(screen.getByRole('checkbox', { name: `选择已阅：合成检验${n}` }))
  }
  await user.click(screen.getByRole('button', { name: '核对选中报告' }))
  await user.click(screen.getByRole('button', { name: '确认选中报告已阅' }))
  const recover = await screen.findByRole('button', { name: '恢复原已阅' })
  await waitFor(() => expect(recover.hasAttribute('disabled')).toBe(false))
  await user.click(recover)
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull())
  await waitFor(() => expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true))
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验3' }))
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(false)
  expect(api.posts).toHaveLength(2)
})

it('影像须真实首帧显示；切换报告后素材变不可读仍立即撤销该份资格，关窗重开也不得继承已显示', async () => {
  const api = server(1), user = userEvent.setup()
  api.update({ ...api.get(), imagingRequests: { draftVersion: 0, requests: [{ id: 'image-request', previousReports: [], indication: '合成指征',
    service: { id: 'image-service', code: 'SYN-CT', name: '合成影像', version: 1, bodySite: '胸部', department: '放射科', examCode: 'chest-ct-plain',
      method: '合成CT平扫', modality: 'CT', applicability: '合成核对', reportSections: ['technique', 'findings', 'impression'] },
    serviceRequestId: 'image-sr', serviceRequestVersion: '1', taskId: 'image-task', taskVersion: '1', version: 1, status: 'reported',
    report: { diagnosticReportId: 'image-report', diagnosticReportVersion: '1', examinedAt: '2026-10-10T10:00:00+08:00', issuedAt: '2026-10-10T10:00:00+08:00',
      findings: '合成所见', impression: '合成影像结论', technique: '合成技术', studyId: 'study-image', revisionNumber: 1, status: 'final' } }] } })
  let firstBlockStarted = false
  let release: () => void = () => {}; api.controls.holdBlock = () => new Promise<void>(resolve => { firstBlockStarted = true; release = resolve })
  const view = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await user.click(screen.getByRole('button', { name: '打开报告：合成影像' }))
  const checkbox = screen.getByRole('checkbox', { name: '选择已阅：合成影像' })
  await screen.findByText('合成影像结论')
  await waitFor(() => expect(firstBlockStarted).toBe(true))
  expect(checkbox.getAttribute('aria-disabled')).toBe('true')
  release()
  await waitFor(() => expect(checkbox.getAttribute('aria-disabled')).not.toBe('true'))
  await user.click(checkbox)
  api.controls.available = false
  await view.client.invalidateQueries({ queryKey: ['outpatient-reader-study', 'study-image'] })
  await waitFor(() => expect(checkbox.getAttribute('aria-disabled')).toBe('true'))
  let blockStarted = false
  api.controls.holdBlock = () => new Promise<void>(resolve => { blockStarted = true; release = resolve })
  api.controls.available = true
  await user.click(screen.getByRole('button', { name: '重新读取影像或切片' }))
  await waitFor(() => expect(blockStarted).toBe(true))
  expect(checkbox.getAttribute('aria-disabled')).toBe('true')
  release()
  await waitFor(() => expect(checkbox.getAttribute('aria-disabled')).not.toBe('true'))
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验1' }))
  expect(checkbox.getAttribute('aria-disabled')).not.toBe('true')
  api.controls.available = false
  await view.client.invalidateQueries({ queryKey: ['outpatient-reader-study', 'study-image'] })
  await waitFor(() => expect(checkbox.getAttribute('aria-disabled')).toBe('true'))
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true)
  await user.click(screen.getByRole('button', { name: '关闭阅读窗口' }))
  await user.click(screen.getByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成影像' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成影像' }).getAttribute('aria-disabled')).toBe('true')
  expect(api.posts).toHaveLength(0)
})

it('查原回执失败或operation不匹配保持未知且零重发；只有明确not-found可原key原body恢复', async () => {
  const api = server(), user = userEvent.setup(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await readAndSelect(user); await confirmSelected(user)
  const recover = await screen.findByRole('button', { name: '恢复原已阅' })
  await waitFor(() => expect(recover.hasAttribute('disabled')).toBe(false))
  api.controls.receiptFailure = true
  await user.click(recover)
  await waitFor(() => expect(recover.hasAttribute('disabled')).toBe(false))
  expect(api.posts).toHaveLength(2)
  expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).toContain('成功 1/3')
  api.controls.receiptFailure = false; api.controls.wrongReceipt = true
  await user.click(recover)
  await waitFor(() => expect(recover.hasAttribute('disabled')).toBe(false))
  expect(api.posts).toHaveLength(2)
  api.controls.wrongReceipt = false; api.controls.missing = true
  await user.click(recover)
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull())
  expect(api.posts).toHaveLength(3)
  expect(api.posts[2]).toEqual(api.posts[1])
  expect(api.get().laboratoryRequests!.requests[1]!.version).toBe(2)
  expect(api.posts.some(item => item.id === 'request-3')).toBe(false)
})

it('成功DTO必须绑定原request/report/version与医生；错误proof保留原意图供回执恢复，不发送后项', async () => {
  const api = server(), user = userEvent.setup(); api.controls.wrongProof = true; mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await readAndSelect(user); await confirmSelected(user)
  const recover = await screen.findByRole('button', { name: '恢复原已阅' })
  await waitFor(() => expect(recover.hasAttribute('disabled')).toBe(false))
  expect(api.posts.map(item => item.id)).toEqual(['request-1'])
  expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).toContain('成功 0/3')
  await user.click(recover)
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原已阅' })).toBeNull())
  expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).toContain('成功 1/3')
  expect(api.posts).toHaveLength(1)
})

it.each([
  { status: 409, zh: '检验报告当前状态为“已被后续版本替代”，版本为 2；本次操作基于版本 1。请刷新后重新确认。', en: 'Laboratory report is currently “Superseded” at version 2; this operation used version 1. Refresh and confirm again.' },
  { status: 403, zh: '请切换到有权限的岗位后重试。', en: 'Switch to an authorized role and try again.' },
])('确定$status失败保留具体原因与原输入，语言切换仍可读；独立后项继续、余项重读后新key重试', async rejection => {
  const api = server(), user = userEvent.setup(); api.controls.loseSecond = false; api.controls.reject = ['request-1']; api.controls.rejectionStatus = rejection.status
  const original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await readAndSelect(user); await confirmSelected(user)
  await waitFor(() => expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).toContain('成功 2/3'))
  expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).toContain(rejection.zh)
  expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).not.toContain(api.posts[0]!.key)
  expect(screen.getByRole('region', { name: '报告完整待确认清单' }).textContent).toContain('合成检验1')
  await waitFor(() => expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true))
  original.unmount(); const english = mount(session, 'en-US')
  await user.click(await screen.findByRole('button', { name: /^(Read reports continuously|View reports)$/ }))
  const results = screen.getByRole('region', { name: 'Report acknowledgement results' })
  expect(results.textContent).toContain(rejection.en)
  expect(results.textContent).not.toContain('Unsafe original key')
  expect(results.textContent).not.toContain(api.posts[0]!.key)
  expect(api.posts).toHaveLength(3)
  english.unmount(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  api.controls.reject = []
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验1' }))
  await confirmSelected(user)
  await waitFor(() => expect(screen.getByRole('region', { name: '报告已阅逐项结果' }).textContent).toContain('成功 1/1'))
  expect(api.posts.map(item => item.id)).toEqual(['request-1', 'request-2', 'request-3', 'request-1'])
  expect(api.posts[3]!.body).toEqual(api.posts[0]!.body)
  expect(api.posts[3]!.key).not.toBe(api.posts[0]!.key)
})

it.each(['report-version', 'request-status'] as const)('发送前发现%s变化显示具体冲突并刷新事实，保留原待办且不发送原Command', async change => {
  const api = server(1), user = userEvent.setup(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user, [1])
  await user.click(screen.getByRole('button', { name: '核对选中报告' }))
  const original = api.get().laboratoryRequests!.requests[0]!
  const changed = change === 'report-version' ? { ...original, version: 2, report: { ...original.report, diagnosticReportVersion: '2', conclusion: '合成新版报告事实' } }
    : { ...original, status: 'acknowledged', version: 2, report: { ...original.report, acknowledgement: { id: 'ack-external', acknowledgedAt: '2026-10-10T11:00:00+08:00', acknowledgedBy: 'another-practitioner' } } }
  api.update({ ...api.get(), laboratoryRequests: { ...api.get().laboratoryRequests, requests: [changed] } })
  await user.click(screen.getByRole('button', { name: '确认选中报告已阅' }))
  const results = await screen.findByRole('region', { name: '报告已阅逐项结果' })
  const conflict = change === 'report-version' ? '检验报告当前状态为“已被后续版本替代”，版本为 2；本次操作基于版本 1。请刷新后重新确认。'
    : '检验申请当前状态为“医生已阅”，版本为 2；本次操作基于版本 1。请刷新后重新确认。'
  await waitFor(() => expect(results.textContent).toContain(conflict))
  await waitFor(() => expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true))
  expect(screen.getByRole('region', { name: '报告完整待确认清单' }).textContent).toContain('报告版本或申请已变化，请重新阅读并核对')
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验1' }))
  if (change === 'report-version') expect(await screen.findByText('合成新版报告事实')).toBeTruthy()
  else expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-disabled')).toBe('true')
  expect(api.posts).toHaveLength(0)
})

it('关闭与刷新只恢复明确勾选，须重读；核对返回、清空选择、移除和确认丢弃均不写已阅', async () => {
  const api = server(), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  await readAndSelect(user, [1, 2])
  await user.click(screen.getByRole('button', { name: '核对选中报告' }))
  expect(screen.getByRole('dialog', { name: '报告已阅核对' })).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '返回阅读' }))
  await user.click(screen.getByRole('button', { name: '关闭阅读窗口' }))
  await user.click(screen.getByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-disabled')).toBe('true')
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true)
  original.unmount(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true)
  await user.click(screen.getByRole('button', { name: '清空已阅选择' }))
  const pending = screen.getByRole('region', { name: '报告完整待确认清单' })
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(2)
  expect(within(pending).getAllByRole('checkbox').every(item => item.getAttribute('aria-checked') === 'false')).toBe(true)
  await user.click(screen.getByRole('button', { name: '移除已阅：合成检验1' }))
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: '丢弃已阅清单' }))
  await user.click(screen.getByRole('button', { name: '保留清单' }))
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: '丢弃已阅清单' }))
  await user.click(screen.getByRole('button', { name: '确认丢弃' }))
  expect(within(pending).queryAllByRole('checkbox')).toHaveLength(0)
  expect(api.posts).toHaveLength(0)
})

it('完整account和actor各维度隔离已选清单；回原身份也需重新阅读，退出登录清理草稿', async () => {
  const api = server(1), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user, [1]); original.unmount()
  const variants: SessionContext[] = [ { ...session, user: { ...session.user, id: 'another-account' } }, { ...session, actor: { ...session.actor, roleCode: 'inpatient-doctor' } },
    ...Object.keys(session.actor).filter(field => field !== 'roleCode').map(field => ({ ...session, actor: { ...session.actor, [field]: 'another-context' } })) ]
  for (const identity of variants) {
    const view = mount(identity)
    await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
    expect(within(screen.getByRole('region', { name: '报告完整待确认清单' })).queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-disabled')).toBe('true')
    view.unmount()
  }
  const returned = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true)
  returned.unmount(); await signOut()
  mount(); await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  expect(within(screen.getByRole('region', { name: '报告完整待确认清单' })).queryAllByRole('checkbox')).toHaveLength(0)
  expect(api.posts).toHaveLength(0)
})

it('同DiagnosticReport ID的版本变化撤旧资格与冻结核对，必须阅读并明确替换为新版行', async () => {
  const api = server(1), user = userEvent.setup(), view = mount()
  api.controls.loseSecond = false
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user, [1])
  await user.click(screen.getByRole('button', { name: '核对选中报告' }))
  const request = api.get().laboratoryRequests!.requests[0]!
  api.update({ ...api.get(), laboratoryRequests: { ...api.get().laboratoryRequests, requests: [{ ...request, version: 2,
    report: { ...request.report, diagnosticReportVersion: '2', conclusion: '合成修订结论' } }] } })
  await view.client.invalidateQueries({ queryKey: ['doctor-case', 'case-1'] })
  await waitFor(() => expect(screen.getByRole('button', { name: '确认选中报告已阅' }).hasAttribute('disabled')).toBe(true))
  await user.click(screen.getByRole('button', { name: '返回阅读' }))
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验1' }))
  await screen.findByText('合成修订结论')
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-checked')).toBe('false')
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true)
  await user.click(screen.getByRole('button', { name: '重新核对此报告' }))
  await confirmSelected(user)
  await waitFor(() => expect(api.posts).toHaveLength(1))
  expect(api.posts[0]!.body).toEqual({ expectedVersions: { 'DiagnosticReport/report-1': '2' }, input: { expectedRequestVersion: 2 } })
})

it.each(['corrupt', 'write-failure'] as const)('草稿%s明确阻写且不能伪装为空或继续改选，恢复存储后人工重新读取', async mode => {
  const api = server(1), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user, [1])
  if (mode === 'corrupt') {
    const key = Object.keys(sessionStorage).find(item => item.startsWith('clinmesh.outpatient-report-reader:'))!
    sessionStorage.setItem(key, '{'); original.unmount(); mount()
    await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  } else {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Synthetic storage write failure') })
    await user.click(screen.getByRole('button', { name: '清空已阅选择' }))
  }
  expect(await screen.findByText('待确认清单存储不可用')).toBeTruthy()
  expect(screen.getByRole('button', { name: '核对选中报告' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('checkbox', { name: '选择已阅：合成检验1' }).getAttribute('aria-disabled')).toBe('true')
  expect(api.posts).toHaveLength(0)
})

it('恢复的结果及核对清单随英文语言切换，临床项目采用当前投影名称', async () => {
  const api = server(), user = userEvent.setup(), original = mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ })); await readAndSelect(user); await confirmSelected(user)
  const recovery = await screen.findByRole('button', { name: '恢复原已阅' })
  await waitFor(() => expect(recovery.hasAttribute('disabled')).toBe(false))
  api.update({ ...api.get(), patient: { ...api.get().patient, name: 'Synthetic Patient' }, laboratoryRequests: { ...api.get().laboratoryRequests,
    requests: api.get().laboratoryRequests!.requests.map((item, n) => ({ ...item, referenceConcept: { ...item.referenceConcept, display: `Synthetic laboratory ${n + 1}` },
      report: { ...item.report, conclusion: `Synthetic conclusion ${n + 1}`, results: item.report!.results.map(result => ({ ...result, display: 'Synthetic measurement' })) } })) } })
  original.unmount(); mount(session, 'en-US')
  await user.click(await screen.findByRole('button', { name: /^(Read reports continuously|View reports)$/ }))
  const dialog = screen.getByRole('dialog', { name: 'Read and acknowledge reports' })
  expect(dialog.textContent).not.toMatch(/\p{Script=Han}/u)
  await user.click(screen.getByRole('button', { name: 'Recover original acknowledgement' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Recover original acknowledgement' })).toBeNull())
  expect(screen.getByRole('region', { name: 'Report acknowledgement results' }).textContent).toContain('Succeeded 2/3')
  expect(api.posts).toHaveLength(2)
})

it('每页10份；全选仅当前页本轮已打开项，跨页搜索筛选保留完整20项且超限不丢选择', async () => {
  const api = server(21), user = userEvent.setup(); mount()
  await user.click(await screen.findByRole('button', { name: /^(连续阅读报告|查看报告)$/ }))
  const pending = screen.getByRole('region', { name: '报告完整待确认清单' })
  const selectPage = () => screen.getByRole('button', { name: '全选本页可确认报告' })
  expect(screen.getAllByRole('checkbox', { name: /^选择已阅：/ })).toHaveLength(10)
  await user.click(selectPage()); expect(within(pending).queryAllByRole('checkbox')).toHaveLength(0)
  for (let n = 1; n <= 10; n++) await user.click(screen.getByRole('button', { name: `打开报告：合成检验${n}` }))
  await user.click(selectPage()); expect(within(pending).getAllByRole('checkbox')).toHaveLength(10)
  await user.click(screen.getByRole('button', { name: '下一页报告' }))
  await user.click(selectPage()); expect(within(pending).getAllByRole('checkbox')).toHaveLength(10)
  for (let n = 11; n <= 20; n++) await user.click(screen.getByRole('button', { name: `打开报告：合成检验${n}` }))
  await user.click(selectPage()); expect(within(pending).getAllByRole('checkbox')).toHaveLength(20)
  await user.click(screen.getByRole('button', { name: '下一页报告' }))
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验21' }))
  await user.click(screen.getByRole('checkbox', { name: '选择已阅：合成检验21' }))
  expect(await screen.findByText('最多保留20项，请先移除不需要的报告')).toBeTruthy()
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(20)
  await user.type(screen.getByRole('textbox', { name: '搜索报告' }), '没有匹配')
  expect(await screen.findByText('没有匹配的报告')).toBeTruthy()
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(20)
  await user.clear(screen.getByRole('textbox', { name: '搜索报告' }))
  await user.click(within(screen.getByRole('group', { name: '筛选报告' })).getByRole('button', { name: '进行中' }))
  expect(screen.getByText('没有匹配的报告')).toBeTruthy()
  expect(within(pending).getAllByRole('checkbox')).toHaveLength(20)
  expect(api.posts).toHaveLength(0)
}, 30_000)

it('复诊摘要只显示本次最新报告并定位对应版本', async () => {
  const open = vi.fn()
  const view = render(<VisitReportSummary detail={facts(0)} locale="zh-CN" onOpen={open} />)
  expect(screen.queryByRole('region', { name: '复诊摘要' })).toBeNull()
  view.rerender(<VisitReportSummary detail={facts(1)} locale="zh-CN" onOpen={open} />)
  const summary = within(screen.getByRole('region', { name: '复诊摘要' }))
  expect(summary.getByText(/合成检验结论1/)).toBeTruthy()
  await userEvent.setup().click(summary.getByRole('button', { name: /合成检验1.*待复核/ }))
  expect(open).toHaveBeenCalledWith('laboratory', 'request-1', 'report-1')
})
