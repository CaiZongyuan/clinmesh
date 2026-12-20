// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { DoctorCompletionActionBar } from './doctor-completion-action.tsx'

afterEach(cleanup)
it('已出均已阅时显示本人跟进在途责任并按服务端预检提交', () => {
  const onSubmit = vi.fn()
  const statusText = '已出报告已阅，3 项在途检查完诊后由本人跟进'
  render(<DoctorCompletionActionBar action={{ error: null, onSubmit, pending: false }} basisCurrent locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onBack={vi.fn()} onNavigate={vi.fn()} preview={{ canComplete: true, encounterId: 'enc', encounterVersion: '1', items: [
    { code: 'required-reports-acknowledged', status: 'complete', statusText, target: 'laboratory' },
  ] }} />)
  expect(screen.queryByText(statusText)).not.toBeNull()
  const review = screen.getByRole('dialog', { name: '完诊核对' })
  expect(onSubmit).not.toHaveBeenCalled()
  within(review).getByRole('button', { name: '签署并完诊' }).click()
  expect(onSubmit).toHaveBeenCalledOnce()
})
it('七项完诊清单在中央核对时呈现并可定位缺项，呈现不提交', () => {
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
  for (const name of ['主诊断', '门诊病历', '用药结论', '报告', '待提交草稿处理', '处置方案', '随访安排']) expect(within(checklist).getByText(name)).toBeTruthy()
  expect(within(checklist).getByRole('button', { name: '前往诊断完成主诊断确认' })).toBeTruthy()
  expect(onSubmit).not.toHaveBeenCalled()
})

it('DR-08 完诊列出未复核版本，主按钮定位未查看报告，已复核报告单独分组并可回看', () => {
  const onRead = vi.fn()
  render(<DoctorCompletionActionBar action={{ error: null, onSubmit: vi.fn(), pending: false }} basisCurrent
    locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onBack={vi.fn()} onNavigate={vi.fn()} onRead={onRead}
    preview={{ canComplete: false, encounterId: 'enc', encounterVersion: '1', items: [
      { code: 'required-reports-acknowledged', status: 'incomplete', statusText: '待查看必要报告', target: 'laboratory' },
    ], reports: [
      { name: '合成检验', reportId: 'lab', version: '1', revision: 2, status: '待查看' },
      { name: '合成影像', reportId: 'img', version: '1', revision: 1, status: '已查看待复核' },
      { name: '合成检查', reportId: 'exam', version: '1', revision: 1, status: '已复核' },
    ] }} />)
  expect(screen.getByText('本次签署一并复核')).toBeTruthy()
  expect(screen.getByText('第 2 版')).toBeTruthy()
  expect(screen.getByText('已查看待复核')).toBeTruthy()
  expect(screen.getByText('已复核')).toBeTruthy()
  screen.getByRole('button', { name: '回看合成检查' }).click()
  expect(onRead).toHaveBeenCalledWith('exam')
  screen.getByRole('button', { name: '还差：查看合成检验' }).click()
  expect(onRead).toHaveBeenCalledWith('lab')
})
