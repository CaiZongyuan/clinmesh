// @vitest-environment jsdom
import type { ClinicalChangesetGroupView } from '@clinmesh/contracts/clinical-proposal'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DownstreamReturnPanel } from './downstream-return-panel.tsx'

afterEach(cleanup)
const returned: ClinicalChangesetGroupView = {
  groupId: 'signed-prescription', groupKind: 'prescription-sheet', investigationKind: null, orderAction: null,
  downstreamStatusSeq: 2,
  stepNo: 3, createdSeq: 4, status: 'committed', executionBinding: 'internal-command',
  payload: { items: [{ rowId: 'rx-1', catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10 }] },
  lockedFieldPaths: [], agentDrafts: [], downstreamStatus: 'returned', downstreamSource: 'internal-pharmacist-review',
  downstreamReason: '请核对疗程', returnResolution: null, createdAt: '2026-08-24T01:00:00.000Z', updatedAt: '2026-08-24T01:01:00.000Z',
}

it('已完成的外部组只展开一次更正来源和理由，不提供重签或放弃', () => {
  const correction = {
    downstreamStatus: 'returned', downstreamStatusSeq: 5, downstreamSource: 'external-system',
    downstreamReason: '请核实已执行剂量', downstreamUpdatedAt: returned.updatedAt,
    returnedBy: '医院药房', returnResolution: 'correction',
  } as const
  const group: ClinicalChangesetGroupView = { ...returned, executionBinding: 'external-write-port',
    downstreamStatus: 'completed', downstreamStatusSeq: 4, downstreamSource: 'external-system',
    downstreamReason: null, returnHistory: [correction, correction] }
  render(<DownstreamReturnPanel changesetId="cs" groups={[group]} locale="zh-CN" onResubmit={vi.fn()} onAbandon={vi.fn()} />)
  expect(screen.getByText('已完成 · 退回更正')).toBeTruthy()
  expect(screen.getByText('医院系统 · 医院药房')).toBeTruthy()
  expect(screen.getByText('请核实已执行剂量').closest('details')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByText('已放弃')).toBeNull()
})

it('原位显示来源理由，修改创建新草稿，放弃处理原提交组', async () => {
  const resubmit = vi.fn().mockResolvedValue(undefined), abandon = vi.fn().mockResolvedValue(undefined)
  render(<DownstreamReturnPanel changesetId="cs" groups={[returned]} locale="zh-CN" onResubmit={resubmit} onAbandon={abandon} />)
  expect(screen.getByText('请核对疗程')).toBeTruthy()
  expect(screen.getByText('药师审方')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'return-4', groupKind: 'prescription-sheet', returnSource: { changesetId: 'cs', groupId: returned.groupId, downstreamStatusSeq: 2 } })))
  fireEvent.click(screen.getByRole('button', { name: '放弃本组' }))
  await waitFor(() => expect(abandon).toHaveBeenCalledWith(returned))
})

it('已丢弃的复制稿保留历史，医生可以再次创建新的重签稿', async () => {
  const resubmit = vi.fn().mockResolvedValue(undefined)
  render(<DownstreamReturnPanel changesetId="cs" groups={[returned, { ...returned, groupId: 'return-4', createdSeq: 5, status: 'discarded', downstreamStatus: null, returnResolution: null }]} locale="zh-CN" onResubmit={resubmit} />)
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'return-4-1' })))
})

it('只展开待办，已解决记录折叠，零待办不显示警示', () => {
  const resolved = { ...returned, groupId: 'done', returnResolution: 'abandoned' as const, downstreamReason: '已核实' }
  const { container, rerender } = render(<DownstreamReturnPanel groups={[returned, resolved]} locale="zh-CN" />)
  const warnings = () => container.querySelectorAll('[data-downstream-returns] [data-variant="warning"]')
  expect(warnings()).toHaveLength(1)
  expect(warnings()[0]?.closest('section')?.dataset.returnedGroupId).toBe(returned.groupId)
  expect(screen.getByText('请核对疗程').closest('details')).toBeNull()
  expect(screen.getByText('已核实').closest('details')?.open).toBe(false)
  rerender(<DownstreamReturnPanel groups={[resolved]} locale="zh-CN" />)
  expect(screen.queryByRole('status')).toBeNull()
  expect(warnings()).toHaveLength(0)
  fireEvent.click(screen.getByText(/退回历史/))
  expect(screen.getByText('已放弃').closest('details')?.open).toBe(true)
})

it('后续受理仍可展开历史，再次退回只警示新序号，按原组与序号去重', () => {
  const record = { downstreamStatus: 'returned' as const, downstreamStatusSeq: 2, downstreamReason: '旧审方理由', downstreamSource: 'external-system' as const,
    downstreamUpdatedAt: returned.updatedAt, returnResolvedAt: returned.updatedAt, returnResolution: 'resubmitted' as const, returnResolvedByGroupId: 'replacement' }
  const accepted = { ...returned, downstreamStatus: 'accepted' as const, downstreamStatusSeq: 3, returnHistory: [record, record] }
  const { container, rerender } = render(<DownstreamReturnPanel groups={[accepted]} locale="zh-CN" />)
  expect(screen.getByText('退回历史 (1)')).toBeTruthy()
  expect(container.querySelectorAll('[data-variant="warning"]')).toHaveLength(0)
  const next = { ...accepted, downstreamStatus: 'cancelled' as const, downstreamStatusSeq: 4, downstreamReason: '最新理由' }
  rerender(<DownstreamReturnPanel groups={[next, { ...accepted, groupId: 'another' }]} locale="zh-CN" />)
  expect(screen.getByText('最新理由').closest('details')).toBeNull()
  expect(container.querySelectorAll('[data-variant="warning"]')).toHaveLength(1)
  fireEvent.click(screen.getByText('退回历史 (2)'))
  expect(screen.getAllByText('旧审方理由')).toHaveLength(2)
  expect(screen.getAllByText('已重新签批')).toHaveLength(2)
})

it('已完诊仍显示迟到退回，已处理或只读时不提供写入口', () => {
  const { rerender } = render(<DownstreamReturnPanel groups={[{ ...returned, downstreamSource: 'external-system' }]} locale="zh-CN" readOnly />)
  expect(screen.getByText('医院系统')).toBeTruthy()
  expect(screen.getByText('请核对疗程')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<DownstreamReturnPanel groups={[{ ...returned, returnResolution: 'resubmitted', returnResolvedByGroupId: 'replacement' }]} locale="zh-CN" />)
  expect(screen.getByText('已重新签批')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
})

it('已完成外部组收到取消更正直接展开且不提供按钮，早期已解决退回保持折叠', () => {
  const earlierResolved = {
    downstreamStatus: 'returned' as const,
    downstreamStatusSeq: 2,
    downstreamSource: 'external-system' as const,
    downstreamReason: '早期已处理退回理由',
    downstreamUpdatedAt: returned.updatedAt,
    returnedBy: '医院药房',
    returnResolution: 'resubmitted' as const,
    returnResolvedByGroupId: 'replacement-1',
    returnResolvedAt: returned.updatedAt,
  }
  const cancelledCorrection = {
    downstreamStatus: 'cancelled' as const,
    downstreamStatusSeq: 6,
    downstreamSource: 'external-system' as const,
    downstreamReason: '院内系统已完成发药后撤销单据更正',
    downstreamUpdatedAt: returned.updatedAt,
    returnResolution: 'correction' as const,
  }
  const group: ClinicalChangesetGroupView = {
    ...returned,
    executionBinding: 'external-write-port',
    downstreamStatus: 'completed',
    downstreamStatusSeq: 4,
    downstreamSource: 'external-system',
    downstreamReason: null,
    returnHistory: [earlierResolved, cancelledCorrection],
  }
  render(<DownstreamReturnPanel changesetId="cs" groups={[group]} locale="zh-CN" onResubmit={vi.fn()} onAbandon={vi.fn()} />)
  const correctionSection = screen.getByText('已完成 · 取消更正').closest('section')!
  expect(correctionSection.textContent).toContain('医院系统')
  expect(screen.getByText('院内系统已完成发药后撤销单据更正').closest('details')).toBeNull()
  expect(screen.getByText('早期已处理退回理由').closest('details')?.open).toBe(false)
  expect(screen.queryByRole('button')).toBeNull()
})

it('忽略同槽空草稿组直接发起修改后重签，但保留对含未采纳建议或已采纳内容草稿的拦截', async () => {
  const resubmit = vi.fn().mockResolvedValue(undefined)
  const emptyDraft: ClinicalChangesetGroupView = {
    ...returned,
    groupId: 'empty-carried-draft',
    createdSeq: 5,
    status: 'draft',
    executionBinding: null,
    payload: {},
    agentDrafts: [],
    downstreamStatus: null,
    downstreamStatusSeq: null,
    downstreamSource: null,
    downstreamReason: null,
    returnResolution: null,
  }
  const { rerender } = render(
    <DownstreamReturnPanel changesetId="cs" groups={[returned, emptyDraft]} locale="zh-CN" onResubmit={resubmit} />,
  )
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.objectContaining({
    groupId: 'return-4',
    groupKind: 'prescription-sheet',
    returnSource: { changesetId: 'cs', groupId: returned.groupId, downstreamStatusSeq: 2 },
  })))
  expect(screen.queryByRole('alert')).toBeNull()

  // 删空列表行后 payload={items:[]}、agentDrafts=[] 同样视为可忽略的空草稿
  resubmit.mockClear()
  rerender(
    <DownstreamReturnPanel
      changesetId="cs"
      groups={[returned, { ...emptyDraft, groupId: 'empty-items-draft', payload: { items: [] } }]}
      locale="zh-CN"
      onResubmit={resubmit}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('alert')).toBeNull()

  // 同槽仍有未采纳智能体建议时不得覆盖，必须显示提示并不触发重签
  resubmit.mockClear()
  rerender(
    <DownstreamReturnPanel
      changesetId="cs"
      groups={[returned, {
        ...emptyDraft,
        groupId: 'unadopted-carried-draft',
        agentDrafts: [{
          draftId: 'draft-rx-2',
          turnId: 'turn-1',
          fieldPath: 'prescription.items',
          rowId: 'rx-2',
          kind: 'list-add',
          value: { catalogItemId: 'medication-acetaminophen', doseText: '500 mg', frequencyCode: 'PRN', routeCode: 'PO', quantity: 6 },
          proposedByActorId: 'actor-clinician-assistant',
          proposedByPractitionerRoleId: null,
          proposedAt: '2026-08-24T01:00:00.000Z',
          sourceReferences: [],
          stale: false,
          staleReason: null,
          staleDetectedAt: null,
          precheck: { status: 'passed', cdsEvaluated: true, checkedAt: '2026-08-24T01:00:00.000Z', issues: [] },
        }],
      }]}
      locale="zh-CN"
      onResubmit={resubmit}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  expect(screen.getByRole('alert').textContent).toContain('已有独立草稿')
  expect(resubmit).not.toHaveBeenCalled()
})

it('medication-conclusion 仅含医生 reason 时不视为空草稿，拦截同槽处方重签避免覆盖', () => {
  const resubmit = vi.fn().mockResolvedValue(undefined)
  const mcReasonOnlyDraft: ClinicalChangesetGroupView = {
    ...returned,
    groupId: 'mc-reason-only',
    groupKind: 'medication-conclusion',
    createdSeq: 5,
    status: 'draft',
    executionBinding: null,
    payload: { reason: '症状轻微，观察随访' },
    lockedFieldPaths: ['medicationConclusion.reason'],
    agentDrafts: [],
    downstreamStatus: null,
    downstreamStatusSeq: null,
    downstreamSource: null,
    downstreamReason: null,
    returnResolution: null,
  }
  render(
    <DownstreamReturnPanel changesetId="cs" groups={[returned, mcReasonOnlyDraft]} locale="zh-CN" onResubmit={resubmit} />,
  )
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  expect(screen.getByRole('alert').textContent).toContain('已有独立草稿')
  expect(resubmit).not.toHaveBeenCalled()
})

it('inpatient-order 关联空草稿不阻塞重签，仅含部分医生内容（如 reason）的关联草稿正常识别为待签批重签草稿', async () => {
  const resubmit = vi.fn().mockResolvedValue(undefined)
  const returnedOrder: ClinicalChangesetGroupView = {
    ...returned,
    groupId: 'ip-order-1',
    groupKind: 'inpatient-order',
    orderAction: 'issue',
    stepNo: 5,
    createdSeq: 1,
    downstreamStatusSeq: 1,
    downstreamSource: 'internal-ward-nurse-verification',
    downstreamReason: '请调整医嘱说明',
    payload: { kind: 'medication', duration: 'temporary', catalogItemId: 'medication-amlodipine', reason: '原说明' },
  }
  const returnSource = { changesetId: 'cs', groupId: returnedOrder.groupId, downstreamStatusSeq: 1 }
  const emptyLinkedDraft: ClinicalChangesetGroupView = {
    ...returnedOrder,
    groupId: 'return-1',
    createdSeq: 2,
    status: 'draft',
    executionBinding: null,
    payload: {},
    lockedFieldPaths: ['inpatientOrder.reason'],
    agentDrafts: [],
    returnSource,
    downstreamStatus: null,
    downstreamStatusSeq: null,
    downstreamSource: null,
    downstreamReason: null,
    returnResolution: null,
  }
  const { rerender } = render(
    <DownstreamReturnPanel changesetId="cs" groups={[returnedOrder, emptyLinkedDraft]} locale="zh-CN" onResubmit={resubmit} />,
  )
  expect(screen.queryByText('已创建重签草稿，待签批')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.objectContaining({
    groupId: 'return-1-1',
    groupKind: 'inpatient-order',
    orderAction: 'issue',
    returnSource,
  })))

  resubmit.mockClear()
  rerender(
    <DownstreamReturnPanel
      changesetId="cs"
      groups={[returnedOrder, { ...emptyLinkedDraft, payload: { reason: '仅写了理由' } }]}
      locale="zh-CN"
      onResubmit={resubmit}
    />,
  )
  expect(screen.getByText('已创建重签草稿，待签批')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  expect(resubmit).not.toHaveBeenCalled()
})

it('多张处方裂变后仅退回 Rx-2 时展示处方号与同批序号，且修改后重签仅回填 Rx-2 药品', async () => {
  const resubmit = vi.fn().mockResolvedValue(undefined)
  const rx1Committed: ClinicalChangesetGroupView = {
    ...returned,
    groupId: 'rx-split-1',
    createdSeq: 1,
    downstreamStatus: null,
    downstreamStatusSeq: null,
    downstreamSource: null,
    downstreamReason: null,
    returnResolution: null,
    prescriptionMeta: {
      prescriptionId: 'rx-id-1',
      prescriptionNumber: 'CM-RX-20260824-0001',
      category: 'western-or-patent',
      batchId: 'batch-1',
      batchSequence: 1,
      batchTotal: 2,
    },
    payload: {
      items: [{ rowId: 'rx-1', catalogItemId: 'med-a', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 }],
    },
  }
  const rx2Returned: ClinicalChangesetGroupView = {
    ...returned,
    groupId: 'rx-split-2',
    createdSeq: 2,
    downstreamStatus: 'returned',
    downstreamStatusSeq: 1,
    downstreamReason: '仅退回第 2 张处方',
    prescriptionMeta: {
      prescriptionId: 'rx-id-2',
      prescriptionNumber: 'CM-RX-20260824-0002',
      category: 'western-or-patent',
      batchId: 'batch-1',
      batchSequence: 2,
      batchTotal: 2,
    },
    payload: {
      items: [{ rowId: 'rx-6', catalogItemId: 'med-b', doseText: '0.5 mg', frequencyCode: 'PRN', routeCode: 'SL', quantity: 1, courseDays: 14 }],
    },
  }
  render(
    <DownstreamReturnPanel
      changesetId="cs-multi"
      groups={[rx1Committed, rx2Returned]}
      locale="zh-CN"
      onResubmit={resubmit}
    />,
  )
  expect(screen.queryByText('CM-RX-20260824-0001')).toBeNull()
  expect(screen.getByText('CM-RX-20260824-0002')).toBeTruthy()
  expect(screen.queryByText('2/2')).toBeNull()
  expect(screen.getByText('1 味药')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.objectContaining({
    groupKind: 'prescription-sheet',
    returnSource: { changesetId: 'cs-multi', groupId: 'rx-split-2', downstreamStatusSeq: 1 },
    operations: [{ kind: 'set', fieldPath: 'prescription.items', value: rx2Returned.payload.items }],
  })))
})
