// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'
import { SubmittingFieldset } from './doctor-case-support.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'

afterEach(cleanup)

it('preserves the search and remaining draft when the first order opens its record details', async () => {
  const workspace = (hasRecords: boolean) => <DoctorOrderWorkspace
    entry={<input aria-label="目录搜索" defaultValue="" />}
    pending={<input aria-label="第二项用量" defaultValue="1" />}
    records={<p>第一项已开具</p>}
    details={<p>第一项正式详情</p>}
    hasRecords={hasRecords}
  />
  const view = render(workspace(false))
  const user = userEvent.setup()
  await user.type(screen.getByRole('textbox', { name: '目录搜索' }), '合成药')
  await user.clear(screen.getByRole('textbox', { name: '第二项用量' }))
  await user.type(screen.getByRole('textbox', { name: '第二项用量' }), '2')
  expect(screen.queryByText('第一项正式详情')).toBeNull()
  view.rerender(workspace(true))
  expect(screen.getByDisplayValue('合成药')).toBeTruthy()
  expect(screen.getByDisplayValue('2')).toBeTruthy()
  expect(screen.getByText('第一项已开具')).toBeTruthy()
  expect(screen.getByText('第一项正式详情')).toBeTruthy()
})

it('keeps a single stable wrapper child inside SubmittingFieldset as lazy sibling sections mount', () => {
  const { container, rerender } = render(
    <SubmittingFieldset disabled={false}>
      <DoctorOrderWorkspace entry={<button type="button">添加诊断</button>} pending={<p>暂无待签批诊断</p>} hasRecords={false} />
    </SubmittingFieldset>,
  )
  const fieldset = container.querySelector('fieldset')
  expect(fieldset).not.toBeNull()
  expect(fieldset?.children).toHaveLength(1)
  const wrapper = fieldset?.firstElementChild
  expect(wrapper?.tagName).toBe('DIV')

  rerender(
    <SubmittingFieldset disabled>
      <DoctorOrderWorkspace entry={<button type="button">添加诊断</button>} pending={<p>暂无待签批诊断</p>} hasRecords={false} />
      <details><summary>专病风险评估与临床评分</summary></details>
    </SubmittingFieldset>,
  )
  expect(fieldset?.children).toHaveLength(1)
  expect(fieldset?.firstElementChild).toBe(wrapper)
  expect(fieldset?.disabled).toBe(true)
  expect(screen.getByRole('button', { name: '添加诊断' }).closest('fieldset')?.disabled).toBe(true)
})
