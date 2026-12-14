// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ReportDraftFeedback, ReportFieldReview } from './report-draft-feedback.tsx'

afterEach(cleanup)
const summary = {
  status: 'applied' as const, previous: '原辅助检查', text: '心电图结果\n血脂结果',
  sources: [
    { name: '心电图', reportId: 'ecg', version: '1', line: '心电图结果' },
    { name: '血脂', reportId: 'lipids', version: '2', line: '血脂结果' },
  ],
}
it('明确提示两份报告已经进入未签病历，只有主动点击才能定位到病历', async () => {
  const onReview = vi.fn()
  const view = render(<ReportDraftFeedback summary={summary} onReview={onReview} zh />)
  expect(screen.getByRole('status').textContent).toContain('已整理 2 份报告')
  expect(screen.getByRole('status').textContent).toContain('辅助检查')
  expect(onReview).not.toHaveBeenCalled()
  await userEvent.setup().click(screen.getByRole('button', { name: '核对病历' }))
  expect(onReview).toHaveBeenCalledOnce()
  view.rerender(<ReportDraftFeedback summary={{ ...summary, status: 'stale' }} onReview={onReview} zh />)
  expect(screen.getByRole('status').textContent).toContain('已修订')
  expect(screen.queryByText('核对病历')).toBeNull()
})
it('手改与报告分开核对，不直接替换医生的辅助检查，来源可追溯', async () => {
  const append = vi.fn()
  const user = userEvent.setup()
  const view = render(<ReportFieldReview summary={{ ...summary, status: 'suggested' }} value="医生保留的描述" onChange={append} zh />)
  expect(append).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '查看报告出处' }))
  expect(screen.getByRole('dialog').textContent).toContain('第 2 版')
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: '追加到辅助检查' }))
  expect(append).toHaveBeenCalledWith('医生保留的描述\n心电图结果\n血脂结果')
  view.rerender(<ReportFieldReview summary={{ ...summary, status: 'stale' }} value="医生保留的描述" onChange={append} zh />)
  expect(screen.queryByText('追加到辅助检查')).toBeNull()
})

it('换版时只替换旧的自动行，保留医生的原话和未变的报告', async () => {
  const onChange = vi.fn()
  const updated = { ...summary, status: 'suggested' as const, obsoleteLines: ['血脂旧值'] }
  render(<ReportFieldReview summary={updated} value={'本人补充。\n心电图结果\n血脂旧值'} onChange={onChange} zh />)
  expect(screen.queryByText('追加到辅助检查')).toBeNull()
  await userEvent.setup().click(screen.getByRole('button', { name: '仅更新修订的报告' }))
  expect(onChange).toHaveBeenCalledWith('本人补充。\n心电图结果\n血脂结果')
})
