// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ReturnReasonAction } from './return-reason-action.tsx'

afterEach(cleanup)

it('退回理由有可见标签，失败反馈关联输入，修改理由后清除错误', async () => {
  const confirm = vi.fn().mockRejectedValueOnce(new Error('请核对退回理由')).mockResolvedValueOnce(undefined)
  render(<ReturnReasonAction locale="zh-CN" label="退回医生" disabled={false} onConfirm={confirm} />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '退回医生' }))
  const input = screen.getByRole('textbox', { name: '退回理由' })
  expect(screen.getByText('退回理由', { selector: 'label' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '确认退回' })).toHaveProperty('disabled', true)
  await user.type(input, '请核对剂量')
  await user.click(screen.getByRole('button', { name: '确认退回' }))
  const error = await screen.findByRole('alert')
  expect(error).toHaveProperty('textContent', '请核对退回理由')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(error.id)
  await user.type(input, '和疗程')
  expect(input.getAttribute('aria-invalid')).not.toBe('true')
  await user.click(screen.getByRole('button', { name: '确认退回' }))
  expect(confirm).toHaveBeenLastCalledWith('请核对剂量和疗程')
})
