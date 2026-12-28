// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentActionProposal } from '@clinmesh/contracts/agent-actions'
import { pendingInpatientAction } from '../inpatient/pending-action.fixture.ts'
import { ClinicalSignBar } from './clinical-sign-bar.tsx'
import { useClinicalChangeset } from './use-clinical-changeset.ts'

function proposal(n: number, fields: Partial<AgentActionProposal> = {}): AgentActionProposal {
  return {
    ...pendingInpatientAction({
      admissionId: 'visit-A', patientId: 'patient-1', proposalId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      allowedRoles: ['inpatient-doctor'], executionIdempotencyKey: `key-${n}`,
    }),
    input: { todoId: `todo-${n}`, action: 'recheck' }, rationale: `复查依据${n}`,
    ...fields,
  }
}

function Bar({ kind, visit, patientId }: { patientId: string; kind: 'inpatient' | 'outpatient'; visit: string }) {
  const controller = useClinicalChangeset({ subjectKind: kind, subjectId: visit, patientId, enabled: true, pollIntervalMs: 0 })
  return <ClinicalSignBar key={controller.approvalScope} changeset={null} locale="zh-CN" pendingActionProposals={controller.pendingActionProposals}
    onPreviewSign={vi.fn()} onSign={vi.fn()}
    onApproveActionProposals={controller.approveActionProposalsMutation.mutateAsync}
    onRejectActionProposal={controller.rejectActionProposalMutation.mutateAsync} />
}

function mount(kind: 'inpatient' | 'outpatient', items: AgentActionProposal[], write?: (path: string, body: string) => Response) {
  const client = new QueryClient()
  const reads = vi.fn((path: string) => {
    const offset = Number(new URL(path, 'http://localhost').searchParams.get('offset'))
    return Response.json({ items: items.slice(offset, offset + 100), total: items.length, limit: 100, offset })
  })
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path.includes('/agent-actions/proposals?')) return reads(path)
    if (init?.method === 'POST') return write?.(path, String(init.body))
    return Response.json({ subjectKind: kind, subjectId: 'visit-A', changeset: null })
  })
  const view = (visit: string, patientId = 'patient-1') => <QueryClientProvider client={client}><Bar patientId={patientId} kind={kind} visit={visit} /></QueryClientProvider>
  const { rerender } = render(view('visit-A'))
  return { reads, switchPatient: () => rerender(view('visit-A', 'patient-2')), switchVisit: () => rerender(view('visit-B')) }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each(['inpatient', 'outpatient'] as const)('%s 只列当前就诊和患者级，切换就诊清空展开态', async kind => {
  const { switchVisit } = mount(kind, [
    proposal(1, { subjectKind: kind }), proposal(2, { subjectKind: kind, subjectId: 'visit-B' }),
    proposal(3, { subjectKind: 'patient', subjectId: 'patient-1' }),
    proposal(4, { subjectKind: null, subjectId: null }),
    proposal(5, { subjectKind: kind, patientId: 'patient-2' }),
  ])
  fireEvent.click(await screen.findByRole('button', { name: '待批准 3' }))
  expect(screen.getByText(/当前就诊.*visit-A/)).toBeTruthy()
  expect(screen.getAllByText(/患者级.*patient-1/)).toHaveLength(2)
  expect(screen.queryByText(/visit-B/)).toBeNull()
  switchVisit()
  expect(screen.queryByRole('button', { name: '全部批准（3）' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '待批准 3' }))
  expect(screen.getByText(/当前就诊.*visit-B/)).toBeTruthy()
  expect(screen.queryByText(/visit-A/)).toBeNull()
})

function receipt(data: unknown) {
  return Response.json({ requestId: 'req', auditId: 'audit', effects: [], warnings: [], data })
}

it('同名操作按参数与理由辨认，拒绝仅命中所选项', async () => {
  const selected = proposal(2, { approvalMode: 'per-item' })
  const write = vi.fn(() => receipt({ proposal: { ...selected, status: 'rejected' } }))
  mount('inpatient', [proposal(1), selected], write)
  fireEvent.click(await screen.findByRole('button', { name: '待批准 2' }))
  expect(screen.queryByRole('button', { name: /全部批准/ })).toBeNull()
  const row = screen.getByText(/todo-2/).closest('li')!
  expect(row.textContent).toContain('复查依据2')
  expect(row.textContent).toContain('逐条批准')
  fireEvent.click(within(row).getByRole('button', { name: '拒绝' }))
  await waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith(
    `/api/his/v1/agent-actions/proposals/${selected.proposalId}/actions/reject`, expect.any(String)))
})

function failed(item: AgentActionProposal) {
  return { proposalId: item.proposalId, proposal: { ...item, status: 'failed' }, ok: false,
    error: { code: 'VERSION_CONFLICT', message: '内部执行详情', httpStatus: 409 } }
}

it('批量仅发送当前可批项，按 ID 映射乱序结果，待批清空后仍能定位失败原因', async () => {
  const first = proposal(1), second = proposal(2)
  const items = [first, proposal(3, { subjectId: 'visit-B' }), second, proposal(4, { approvalMode: 'per-item' })]
  const write = vi.fn((_path: string, _body: string) => {
    items.splice(0)
    return receipt({ results: [failed(second), {
      proposalId: first.proposalId, proposal: { ...first, status: 'executed' }, ok: true, error: null,
    }] })
  })
  const { reads } = mount('inpatient', items, write)
  fireEvent.click(await screen.findByRole('button', { name: '待批准 3' }))
  fireEvent.click(screen.getByRole('button', { name: '全部批准（2）' }))
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
  expect(write).toHaveBeenCalledTimes(1)
  expect(JSON.parse(write.mock.calls[0]![1]).input.proposalIds).toEqual([first.proposalId, second.proposalId])
  expect((await screen.findByText(/待办版本已变化/)).closest('li')?.textContent).toContain('todo-2')
  expect(screen.getByText(/已执行/).closest('li')?.textContent).toContain('todo-1')
  expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
})

it('单条业务失败不会误报成功，旧列表不能再次提交已终结操作', async () => {
  const item = proposal(1)
  mount('inpatient', [item], () => receipt({ results: [failed(item)] }))
  fireEvent.click(await screen.findByRole('button', { name: '待批准 1' }))
  fireEvent.click(screen.getByRole('button', { name: '批准' }))
  expect(await screen.findByText(/执行失败.*待办版本已变化/)).toBeTruthy()
  expect(screen.queryByText(/内部/)).toBeNull()
  expect(screen.queryByText(/已执行/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '关闭结果' }))
  expect(screen.queryByRole('button', { name: /待批准/ })).toBeNull()
})

it('整批预检拒绝逐项显示原因，不误报成功或移除待批项', async () => {
  mount('inpatient', [proposal(1), proposal(2)], () => Response.json({
    error: { code: 'PROPOSAL_NOT_BATCH_APPROVABLE', message: '内部策略详情' },
  }, { status: 409 }))
  fireEvent.click(await screen.findByRole('button', { name: '待批准 2' }))
  fireEvent.click(screen.getByRole('button', { name: '全部批准（2）' }))
  expect(await screen.findAllByText(/审批策略已变更/)).toHaveLength(2)
  expect(screen.queryByText(/内部/)).toBeNull()
  expect(screen.queryByText(/已执行/)).toBeNull()
  expect(screen.getAllByRole('button', { name: '批准' })).toHaveLength(2)
})

it.each(['inpatient', 'outpatient'] as const)('%s 其他就诊占满第一页仍能审批后页的当前就诊和患者级提议', async kind => {
  const current = proposal(101, { subjectKind: kind })
  const patient = proposal(102, { subjectKind: 'patient', subjectId: 'patient-1' })
  const write = vi.fn((_path: string, _body: string) => receipt({ results: [failed(current), failed(patient)] }))
  mount(kind, [
    ...Array.from({ length: 100 }, (_, i) => proposal(i, { subjectKind: kind, subjectId: 'visit-B' })),
    current, patient,
  ], write)
  fireEvent.click(await screen.findByRole('button', { name: '待批准 2' }))
  fireEvent.click(screen.getByRole('button', { name: '全部批准（2）' }))
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
  expect(JSON.parse(write.mock.calls[0]![1]).input.proposalIds).toEqual([current.proposalId, patient.proposalId])
})

it('仅批准标明的前 50 条可批项，保留逐条项和超出上限的项', async () => {
  const batch = Array.from({ length: 51 }, (_, i) => proposal(i + 1))
  const write = vi.fn((_path: string, _body: string) => receipt({ results: batch.slice(0, 50).map(failed) }))
  mount('inpatient', [proposal(99, { approvalMode: 'per-item' }), ...batch], write)
  fireEvent.click(await screen.findByRole('button', { name: '待批准 52' }))
  expect(screen.getAllByText('本批批准')).toHaveLength(50)
  expect(screen.getByText('下批待审').closest('li')?.textContent).toContain('todo-51')
  fireEvent.click(screen.getByRole('button', { name: '批准前 50 条可批项（共 51 条）' }))
  await screen.findByRole('button', { name: '待批准 2' })
  expect(write).toHaveBeenCalledTimes(1)
  expect(JSON.parse(write.mock.calls[0]![1]).input.proposalIds).toEqual(batch.slice(0, 50).map(item => item.proposalId))
  expect(screen.getAllByRole('button', { name: '批准' })).toHaveLength(2)
})

it('拒绝失败且错误码未知时仍隐藏服务端详情', async () => {
  mount('inpatient', [proposal(1)], () => Response.json({
    error: { code: 'CHANGESET_UNKNOWN', message: '内部拒绝详情' },
  }, { status: 409 }))
  fireEvent.click(await screen.findByRole('button', { name: '待批准 1' }))
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
  expect(await screen.findByText('审批未完成，请刷新后核对提议状态')).toBeTruthy()
  expect(screen.queryByText(/内部/)).toBeNull()
  expect(screen.getByRole('button', { name: '拒绝' })).toBeTruthy()
})

it.each(['inpatient', 'outpatient'] as const)('%s 单独切换患者时清空审批结果和展开态', async kind => {
  const first = proposal(1, { subjectKind: kind })
  const { switchPatient, reads } = mount(kind, [
    first, proposal(2, { subjectKind: kind }), proposal(3, { subjectKind: kind, patientId: 'patient-2' }),
  ], () => receipt({ results: [failed(first)] }))
  fireEvent.click(await screen.findByRole('button', { name: '待批准 2' }))
  fireEvent.click(within(screen.getByText(/todo-1/).closest('li')!).getByRole('button', { name: '批准' }))
  await screen.findByText(/待办版本已变化/)
  expect(screen.getByText(/todo-2/)).toBeTruthy()
  switchPatient()
  const toggle = await screen.findByRole('button', { name: '待批准 1' })
  expect(reads).toHaveBeenLastCalledWith(expect.stringContaining('patientId=patient-2'))
  expect(screen.queryByText('审批结果')).toBeNull()
  expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
  fireEvent.click(toggle)
  expect(screen.getByText(/todo-3/)).toBeTruthy()
  expect(screen.queryByText(/todo-[12]/)).toBeNull()
})

it('住院同患者切换不同住院时清空审批结果反馈并过滤同患者门诊提议', async () => {
  const first = proposal(1, { subjectKind: 'inpatient', subjectId: 'visit-A' })
  const second = proposal(2, { subjectKind: 'inpatient', subjectId: 'visit-B' })
  const outpatient = proposal(3, { subjectKind: 'outpatient', subjectId: 'case-1' })
  const { switchVisit } = mount('inpatient', [first, second, outpatient], () => receipt({
    results: [{
      proposalId: first.proposalId,
      proposal: { ...first, status: 'failed' },
      ok: false,
      error: { code: 'INPATIENT_DRG_REVIEW_STALE', message: '内部待办版本详情', httpStatus: 409 },
    }],
  }))
  fireEvent.click(await screen.findByRole('button', { name: '待批准 1' }))
  fireEvent.click(screen.getByRole('button', { name: '批准' }))
  expect(await screen.findByText(/执行失败.*待办版本已变化/)).toBeTruthy()
  expect(screen.queryByText(/内部/)).toBeNull()
  expect(screen.queryByText(/case-1/)).toBeNull()
  switchVisit()
  expect(screen.queryByText('审批结果')).toBeNull()
  expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: '待批准 1' }))
  expect(screen.getByText(/当前就诊.*visit-B/)).toBeTruthy()
  expect(screen.queryByText(/visit-A/)).toBeNull()
  expect(screen.queryByText(/case-1/)).toBeNull()
})

it('精准映射 ROLE_NOT_ALLOWED 与 EXPECTED_VERSION_CONFLICT 而不落入泛化兜底', async () => {
  const first = proposal(1, { operationId: 'inpatient.material-estimate.request', commandOperation: 'inpatient.material-estimate.request' })
  const second = proposal(2, { operationId: 'inpatient.material-estimate.request', commandOperation: 'inpatient.material-estimate.request' })
  mount('inpatient', [first, second], () => receipt({
    results: [
      {
        proposalId: first.proposalId,
        proposal: { ...first, status: 'failed' },
        ok: false,
        error: { code: 'EXPECTED_VERSION_CONFLICT', message: '内部版本详情', httpStatus: 409 },
      },
      {
        proposalId: second.proposalId,
        proposal: { ...second, status: 'pending' },
        ok: false,
        error: { code: 'ROLE_NOT_ALLOWED', message: '内部权限详情', httpStatus: 403 },
      },
    ],
  }))
  fireEvent.click(await screen.findByRole('button', { name: '待批准 2' }))
  fireEvent.click(screen.getByRole('button', { name: '全部批准（2）' }))
  expect(await screen.findByText(/执行失败.*记录版本变化，请重新核对/)).toBeTruthy()
  expect(await screen.findByText(/执行失败.*当前角色无审批权限/)).toBeTruthy()
  expect(screen.queryByText(/内部/)).toBeNull()
  expect(screen.queryByText(/审批未完成/)).toBeNull()
})

it('待批准 N 通过向上 Popover 浮层（role=dialog）展示且保留 aria-expanded 状态', async () => {
  mount('outpatient', [proposal(1, { subjectKind: 'outpatient' })])
  const trigger = await screen.findByRole('button', { name: '待批准 1' })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  const popover = document.querySelector<HTMLElement>('[data-changeset-approvals-drawer="true"]')
  expect(popover).not.toBeNull()
  expect(popover?.getAttribute('role')).toBe('dialog')
})
