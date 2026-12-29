// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createPreloadableLoader, lazyWorkspace } from './lazy-workspace.tsx'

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

it('成功加载后缓存组件实例，重挂与 preload 预热后同步渲染不再闪烁占位', async () => {
  const load = vi.fn(async () => ({ default: ({ label }: { label: string }) => <p>{label}</p> }))
  const loader = createPreloadableLoader(load)
  const Cached = lazyWorkspace(loader, 'parent', () => <p>加载中占位</p>)

  // 预热完成后首次挂载直接同步渲染，不落入 fallback
  loader.preload()
  await act(async () => { await Promise.resolve() })
  expect(load).toHaveBeenCalledTimes(1)

  const first = render(<Cached label="预热即出" />)
  expect(screen.queryByText('加载中占位')).toBeNull()
  expect(screen.getByText('预热即出')).toBeDefined()
  first.unmount()

  // 再次挂载直接复用已解析组件，不重调 load 也不闪烁占位
  render(<Cached label="二次秒开" />)
  expect(screen.queryByText('加载中占位')).toBeNull()
  expect(screen.getByText('二次秒开')).toBeDefined()
  expect(load).toHaveBeenCalledTimes(1)
})

it('首次异步加载完成后父级重渲染不会卸载子组件状态，卸载后再挂则同步渲染', async () => {
  function StatefulPanel({ label }: { label: string }) {
    const [count, setCount] = useState(0)
    return (
      <div>
        <span>{label}:{count}</span>
        <button type="button" onClick={() => setCount(value => value + 1)}>+1</button>
      </div>
    )
  }

  let resolveLoad!: () => void
  const gate = new Promise<void>(resolve => { resolveLoad = resolve })
  const load = vi.fn(async () => {
    await gate
    return { default: StatefulPanel }
  })
  const Cached = lazyWorkspace(load, 'parent', () => <p>加载中占位</p>)

  const view = render(<Cached label="v1" />)
  expect(screen.getByText('加载中占位')).toBeDefined()

  await act(async () => { resolveLoad() })
  expect(await screen.findByText('v1:0')).toBeDefined()

  fireEvent.click(screen.getByRole('button', { name: '+1' }))
  expect(screen.getByText('v1:1')).toBeDefined()

  // 父级重渲染：不能从 Suspense 切换为直出而导致子组件卸载丢状态
  view.rerender(<Cached label="v2" />)
  expect(screen.getByText('v2:1')).toBeDefined()

  // 卸载后再挂载：复用已解析组件，同步渲染不闪烁占位
  view.unmount()
  render(<Cached label="v3" />)
  expect(screen.queryByText('加载中占位')).toBeNull()
  expect(screen.getByText('v3:0')).toBeDefined()
  expect(load).toHaveBeenCalledTimes(1)
})

it('preload 失败时不污染缓存，后续挂载仍可重试成功', async () => {
  const load = vi.fn(async () => ({ default: () => <p>重试恢复</p> }))
    .mockRejectedValueOnce(new Error('network blip'))
  const loader = createPreloadableLoader(load)
  const Cached = lazyWorkspace(loader, 'local')

  loader.preload()
  await act(async () => { await Promise.resolve() })
  expect(loader.getResolved()).toBeUndefined()

  render(<Cached />)
  expect(await screen.findByText('重试恢复')).toBeDefined()
  expect(load).toHaveBeenCalledTimes(2)
})
