// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { lazyWorkspace } from './lazy-workspace.tsx'

afterEach(cleanup)

it('does not render a late workspace after the user has switched roles', async () => {
  let finishLoading!: () => void
  const pending = new Promise<void>(resolve => { finishLoading = resolve })
  const previous = vi.fn(() => <p>原岗位病例</p>)
  const Previous = lazyWorkspace(async () => {
    await pending
    return { default: previous }
  })
  const Current = lazyWorkspace(async () => ({ default: () => <p>当前岗位队列</p> }))
  const view = render(<Previous />)
  view.rerender(<Current />)
  await screen.findByText('当前岗位队列')
  await act(async () => { finishLoading() })
  expect(previous).not.toHaveBeenCalled()
  expect(screen.getByText('当前岗位队列')).toBeDefined()
})

it('loads a workspace only on demand and retries a failed chunk without reloading the page', async () => {
  const load = vi.fn(async () => ({ default: ({ label }: { label: string }) => <p>{label}</p> }))
    .mockRejectedValueOnce(new Error('chunk unavailable'))
  const Workspace = lazyWorkspace(load)
  expect(load).not.toHaveBeenCalled()
  render(<Workspace label="门诊" />)
  const retry = await screen.findByRole('button', { name: /重试|retry/i })
  fireEvent.click(retry)
  expect(await screen.findByText('门诊')).toBeDefined()
  expect(load).toHaveBeenCalledTimes(2)
})
