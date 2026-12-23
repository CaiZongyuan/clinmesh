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

it('失效模块自动刷新一次，刷新后再失败只能手动整页重载', async () => {
  const reload = vi.fn()
  const fetch = vi.fn().mockResolvedValue(new Response())
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('location', { pathname: '/consultation', search: '?case=private', reload })
  const Workspace = lazyWorkspace(async () => {
    throw Object.assign(new TypeError('Failed to fetch dynamically imported module: https://example.org/assets/main-Abcd1234.js?case=private'), {
      [Symbol.for('clinmesh.missingChunk')]: true,
    })
  })
  try {
    const view = render(<Workspace />)
    await screen.findByRole('button', { name: '重试' })
    expect(reload).toHaveBeenCalledTimes(1)
    view.unmount()
    render(<Workspace />)
    const retry = await screen.findByRole('button', { name: '重试' })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    const options = fetch.mock.calls[0]![1]
    expect(options.keepalive).toBe(true)
    expect(options.referrerPolicy).toBe('no-referrer')
    expect(options.body).not.toContain('private')
    expect(JSON.parse(options.body)).toMatchObject({
      route: '/consultation', type: 'TypeError', message: 'Failed to fetch dynamically imported module',
    })
    fireEvent.click(retry)
    expect(reload).toHaveBeenCalledTimes(2)
  } finally {
    sessionStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('会话存储不可用时保留手动重载，上报失败不影响操作', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { pathname: '/settings', reload })
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  vi.stubGlobal('sessionStorage', { getItem() { throw new Error('disabled') } })
  const Workspace = lazyWorkspace(async () => {
    throw Object.assign(new TypeError('Failed to fetch dynamically imported module: /assets/example.js'), {
      [Symbol.for('clinmesh.missingChunk')]: true,
    })
  })
  try {
    render(<Workspace />)
    const retry = await screen.findByRole('button', { name: '重试' })
    expect(reload).not.toHaveBeenCalled()
    fireEvent.click(retry)
    expect(reload).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('没有文件失效证据时，浏览器导入异常仍在原页重试', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { pathname: '/registration', reload })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response()))
  const load = vi.fn(async () => ({ default: () => <p>挂号记录</p> }))
    .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module: /assets/example.js'))
  const Workspace = lazyWorkspace(load)
  try {
    render(<Workspace />)
    fireEvent.click(await screen.findByRole('button', { name: '重试' }))
    expect(reload).not.toHaveBeenCalled()
    expect(await screen.findByText('挂号记录')).toBeDefined()
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    sessionStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('overlay 模式加载浮层模块时不渲染占位骨架屏，避免顶栏按钮下方跳出空白区块', async () => {
  let resolveLoad!: () => void
  const gate = new Promise<void>(resolve => { resolveLoad = resolve })
  const Overlay = lazyWorkspace(async () => {
    await gate
    return { default: () => <p>已挂载浮层</p> }
  }, 'overlay')

  const { container } = render(
    <div>
      <button type="button">诊疗回顾</button>
      <Overlay />
    </div>,
  )

  expect(container.querySelector('[data-slot="skeleton"]')).toBeNull()
  expect(container.querySelectorAll('div')).toHaveLength(1)

  await act(async () => { resolveLoad() })
  expect(await screen.findByText('已挂载浮层')).toBeDefined()
})
