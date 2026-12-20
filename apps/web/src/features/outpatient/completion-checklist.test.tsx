// @vitest-environment jsdom
import {
  coreEncounterCompletionItemCodeSchema,
  encounterCompletionPreviewSchema,
  type EncounterCompletionItem,
  type EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-catalogs.ts'
import { EncounterCompletionChecklist } from './completion-checklist.tsx'

afterEach(cleanup)

const messages = getWorkspaceMessages('zh-CN')

type CoreCompletionCode = (typeof coreEncounterCompletionItemCodeSchema.options)[number]

const checklistExpectations: Record<CoreCompletionCode, [EncounterCompletionItem['status'], EncounterCompletionItem['target'], string]> = {
  'primary-diagnosis-confirmed': ['incomplete', 'diagnosis', '尚未确认主诊断'],
  'clinical-document-signed': ['incomplete', 'clinical-document', '尚未签署病历'],
  'required-reports-acknowledged': ['complete', 'laboratory', '已查阅必需报告'],
  'medication-conclusion-recorded': ['complete', 'medication-conclusion', '已记录用药结论'],
  'no-pending-drafts': ['complete', 'clinical-document', '无待处理草稿'],
  'disposition-complete': ['incomplete', 'clinical-document', '待填写处置方案'],
  'follow-up-complete': ['complete', 'clinical-document', '随访已安排'],
}

function checklistPreview(overrides: Partial<Record<EncounterCompletionItem['code'], EncounterCompletionItem['status']>> = {}): EncounterCompletionPreview {
  return encounterCompletionPreviewSchema.parse({
    canComplete: false, encounterId: 'encounter-checklist', encounterVersion: '1',
    items: Object.entries(checklistExpectations).map(([code, [status, target, statusText]]) => ({
      code, target,
      statusText: overrides[code as EncounterCompletionItem['code']] === 'complete' ? '已完成核验' : statusText,
      status: overrides[code as EncounterCompletionItem['code']] ?? status,
    })),
  })
}

describe('EncounterCompletionChecklist 完诊检查单', () => {
  it('呈现全部七项：未完项带项名、状态与前往按钮，完成项逐行标记且无按钮', () => {
    const onNavigate = vi.fn()
    render(<EncounterCompletionChecklist completion={checklistPreview()} locale="zh-CN" messages={messages} onNavigate={onNavigate} />)
    for (const label of ['主诊断', '门诊病历', '报告', '用药结论', '待提交草稿处理', '处置方案', '随访安排']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(3)
    expect(screen.getByRole('button', { name: '前往诊断完成主诊断确认' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '前往病历记录完成门诊病历签署' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '前往病历记录完成处置方案' })).toBeTruthy()
    expect(screen.getAllByLabelText('已完成')).toHaveLength(4)
    expect(screen.getByText('报告')).toBeTruthy()
    expect(screen.getByText('用药结论')).toBeTruthy()
    expect(screen.getByText('随访安排')).toBeTruthy()
  })

  it('点击前往按钮导航到检查项对应页签', async () => {
    const onNavigate = vi.fn()
    const user = userEvent.setup()
    render(<EncounterCompletionChecklist completion={checklistPreview()} locale="zh-CN" messages={messages} onNavigate={onNavigate} />)
    await user.click(screen.getByRole('button', { name: '前往诊断完成主诊断确认' }))
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(onNavigate).toHaveBeenCalledWith('diagnosis')
    await user.click(screen.getByRole('button', { name: '前往病历记录完成门诊病历签署' }))
    expect(onNavigate).toHaveBeenLastCalledWith('clinical-document')
  })

  it('未提供导航回调时不渲染前往按钮，检查单保持只读呈现', () => {
    render(<EncounterCompletionChecklist completion={checklistPreview()} locale="zh-CN" messages={messages} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.getByText('主诊断')).toBeTruthy()
    expect(screen.getByText('尚未确认主诊断')).toBeTruthy()
  })

  it('全部完成时只呈现完成清点，不列未完项', () => {
    const statuses = Object.fromEntries(
      (Object.keys(checklistExpectations) as EncounterCompletionItem['code'][]).map(code => [code, 'complete']),
    ) as Record<EncounterCompletionItem['code'], EncounterCompletionItem['status']>
    render(<EncounterCompletionChecklist completion={checklistPreview(statuses)} locale="zh-CN" messages={messages} onNavigate={vi.fn()} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.getAllByLabelText('已完成')).toHaveLength(7)
    expect(screen.queryByText('尚未确认主诊断')).toBeNull()
    expect(screen.getByText('主诊断').parentElement?.querySelector('[aria-label=已完成]')).toBeTruthy()
  })

  it('英文区域使用英文项名、分区名与完成清点', () => {
    const en = getWorkspaceMessages('en-US')
    render(<EncounterCompletionChecklist completion={checklistPreview()} locale={'en-US' as WorkspaceLocale} messages={en} onNavigate={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Go to Diagnosis to complete: Primary diagnosis' })).toBeTruthy()
    expect(screen.getAllByLabelText('Complete')).toHaveLength(4)
    expect(screen.getByText('Reports')).toBeTruthy()
  })
})
