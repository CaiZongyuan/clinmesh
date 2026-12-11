// @vitest-environment jsdom
import type { ClinicalChangesetGroupView } from '@clinmesh/contracts/clinical-proposal'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DownstreamReturnPanel } from './downstream-return-panel.tsx'

afterEach(cleanup)
const returned: ClinicalChangesetGroupView = {
  groupId: 'signed-prescription', groupKind: 'prescription-sheet', investigationKind: null, orderAction: null,
  stepNo: 3, createdSeq: 4, status: 'committed', executionBinding: 'internal-command',
  payload: { items: [{ rowId: 'rx-1', catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10 }] },
  lockedFieldPaths: [], agentDrafts: [], downstreamStatus: 'returned', downstreamSource: 'internal-pharmacist-review',
  downstreamReason: '请核对疗程', returnResolution: null, createdAt: '2026-08-24T01:00:00.000Z', updatedAt: '2026-08-24T01:01:00.000Z',
}

it('原位显示来源理由，修改创建新草稿，放弃处理原提交组', async () => {
  const resubmit = vi.fn().mockResolvedValue(undefined), abandon = vi.fn().mockResolvedValue(undefined)
  render(<DownstreamReturnPanel groups={[returned]} locale="zh-CN" onResubmit={resubmit} onAbandon={abandon} />)
  expect(screen.getByText('请核对疗程')).toBeTruthy()
  expect(screen.getByText('药师审方')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'return-4', groupKind: 'prescription-sheet' })))
  fireEvent.click(screen.getByRole('button', { name: '放弃本组' }))
  await waitFor(() => expect(abandon).toHaveBeenCalledWith(returned))
})

it('已丢弃的复制稿保留历史，医生可以再次创建新的重签稿', async () => {
  const resubmit = vi.fn().mockResolvedValue(undefined)
  render(<DownstreamReturnPanel groups={[returned, { ...returned, groupId: 'return-4', createdSeq: 5, status: 'discarded', downstreamStatus: null, returnResolution: null }]} locale="zh-CN" onResubmit={resubmit} />)
  fireEvent.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(resubmit).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'return-4-1' })))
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
