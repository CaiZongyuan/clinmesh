// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { DoctorCompletionActionBar } from './doctor-completion-action.tsx'

afterEach(cleanup)
it('七项完诊清单只在底部核对入口呈现并可定位缺项，呈现不提交', () => {
  const onSubmit = vi.fn()
  render(<DoctorCompletionActionBar action={{ error: null, onSubmit, pending: false }} basisCurrent locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onBack={vi.fn()} onNavigate={vi.fn()} preview={{ canComplete: false, encounterId: 'enc', encounterVersion: '1', items: [
    { code: 'primary-diagnosis-confirmed', status: 'incomplete', statusText: '尚未确认主诊断', target: 'diagnosis' },
    { code: 'clinical-document-signed', status: 'incomplete', statusText: '尚未签署', target: 'clinical-document' },
    { code: 'required-reports-acknowledged', status: 'complete', statusText: '已阅', target: 'laboratory' },
    { code: 'medication-conclusion-recorded', status: 'complete', statusText: '已记录', target: 'medication-conclusion' },
    { code: 'no-pending-drafts', status: 'complete', statusText: '无草稿', target: 'clinical-document' },
    { code: 'disposition-complete', status: 'complete', statusText: '已记录', target: 'clinical-document' },
    { code: 'follow-up-complete', status: 'complete', statusText: '已记录', target: 'clinical-document' },
  ] }} />)
  const checklist = screen.getByRole('region', { name: '完诊清单' })
  for (const name of ['主诊断确认', '门诊病历签署', '必需报告查阅', '用药结论记录', '待提交草稿处理', '处置方案', '随访安排']) expect(within(checklist).getByText(name)).toBeTruthy()
  expect(within(checklist).getByRole('button', { name: '前往诊断完成主诊断确认' })).toBeTruthy()
  expect(onSubmit).not.toHaveBeenCalled()
})
