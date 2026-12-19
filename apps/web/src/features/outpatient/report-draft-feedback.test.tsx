// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ReportSuggestion, safeReports } from './report-draft-feedback.tsx'

afterEach(cleanup)
const summary = {
  status: 'suggested' as const, previous: '原辅助检查', text: '心电图结果\n血脂结果',
  sources: [
    { name: '心电图', reportId: 'ecg', version: '1', line: '心电图结果' },
    { name: '血脂', reportId: 'lipids', previousReports: [{ reportId: 'old', line: '血脂旧值' }], version: '2', line: '血脂结果' },
  ],
}

it('来源按编号和版本显示，只有主动采纳才提交，已失效的建议不能批量写入', async () => {
  const submit = vi.fn()
  const user = userEvent.setup()
  const source = summary.sources[1]!
  const view = render(<ReportSuggestion source={source} value="医生补充" submit={submit} zh disabled={false} />)
  expect(submit).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: /报告 v2/ }))
  expect(screen.getByRole('dialog').textContent).toContain('lipids · v2')
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: '采纳' }))
  expect(submit).toHaveBeenCalledWith({ reportId: 'lipids', version: '2', action: 'adopt' })
  view.rerender(<ReportSuggestion source={source} value="血脂结果" submit={submit} zh disabled={false} />)
  expect(screen.queryByRole('button', { name: '采纳' })).toBeNull()
  expect(safeReports({ ...summary, status: 'stale' }, '')).toEqual([])
})

it('修订与新增并存，带批注的旧行只能手动核对，超长和已采纳的同义改写不重复追加', () => {
  expect(safeReports(summary, '本人补充。\n血脂旧值')).toHaveLength(2)
  const value = '血脂旧值（批注）'
  expect(safeReports(summary, value).map(item => item.reportId)).toEqual(['ecg'])
  render(<ReportSuggestion source={summary.sources[1]!} value={value} submit={vi.fn()} zh disabled={false} />)
  expect(screen.getByTitle(/旧行含批注/)).toBeTruthy()
  expect(screen.getByRole('button', { name: '采纳' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: '修改' }).hasAttribute('disabled')).toBe(false)
  expect(safeReports(summary, '文'.repeat(4000))).toEqual([])
  expect(safeReports({ ...summary, sources: [{ ...summary.sources[0]!, decision: 'edit' }] }, '心电检查所见')).toEqual([])
})

it('单条修改和忽略只针对当前版本', async () => {
  const submit = vi.fn()
  const user = userEvent.setup()
  render(<ReportSuggestion source={summary.sources[1]!} value="血脂旧值" submit={submit} zh disabled={false} />)
  expect(document.querySelector('del')?.textContent).toBe('旧值')
  expect(document.querySelector('ins')?.textContent).toBe('结果')
  await user.click(screen.getByRole('button', { name: '修改' }))
  await user.type(screen.getByLabelText('修改报告建议'), '补充')
  await user.click(screen.getByRole('button', { name: '保存修改' }))
  expect(submit).toHaveBeenCalledWith({ reportId: 'lipids', version: '2', action: 'edit', text: '血脂结果补充' })
  await user.click(screen.getByRole('button', { name: '取消修改' }))
  await user.click(screen.getByRole('button', { name: '忽略' }))
  expect(submit).toHaveBeenCalledWith({ reportId: 'lipids', version: '2', action: 'ignore' })
})

it('超长时勾选禁用且提供原因，修改缩短后可保存', async () => {
  const submit = vi.fn()
  const user = userEvent.setup()
  render(<ReportSuggestion source={summary.sources[0]!} value={'文'.repeat(3997)} submit={submit} zh disabled={false} />)
  expect(screen.getByRole('button', { name: '采纳' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByTitle('合并后超出 4000 字')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '修改' }))
  await user.clear(screen.getByLabelText('修改报告建议'))
  await user.type(screen.getByLabelText('修改报告建议'), '复核')
  await user.click(screen.getByRole('button', { name: '保存修改' }))
  expect(submit).toHaveBeenCalledWith({ reportId: 'ecg', version: '1', action: 'edit', text: '复核' })
})
