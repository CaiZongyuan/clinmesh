// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdvicePortal, useAssistantRailControls } from './advice-slot.tsx'
import { AppearanceProvider } from './appearance-context.tsx'
import { doctorSession } from './role-workspaces.fixture.ts'
import { WebRuntimeProvider } from './web-runtime.tsx'
import { WorkspaceShell } from './workspace-shell.tsx'

function createViewportMediaController(initialNarrow: boolean) {
  let narrow = initialNarrow
  const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>()

  const stub = vi.fn((query: string): MediaQueryList => {
    return {
      get matches() {
        return query.includes('max-width: 1023px') ? narrow : false
      },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn((event: string, listener: EventListenerOrEventListenerObject) => {
        if (event !== 'change' || typeof listener !== 'function') return
        const set = listeners.get(query) ?? new Set()
        set.add(listener as (event: MediaQueryListEvent) => void)
        listeners.set(query, set)
      }),
      removeEventListener: vi.fn((event: string, listener: EventListenerOrEventListenerObject) => {
        if (event !== 'change' || typeof listener !== 'function') return
        listeners.get(query)?.delete(listener as (event: MediaQueryListEvent) => void)
      }),
      dispatchEvent: vi.fn(() => true),
    }
  })
  vi.stubGlobal('matchMedia', stub)

  return {
    setNarrow(next: boolean) {
      narrow = next
      for (const [query, set] of listeners) {
        if (!query.includes('max-width: 1023px')) continue
        for (const listener of set) {
          listener({ matches: narrow, media: query } as MediaQueryListEvent)
        }
      }
    },
  }
}

function AdviceStubWithCount({ count }: { readonly count: number }) {
  const rail = useAssistantRailControls()
  const setCount = rail?.setAdvicePendingCount
  useEffect(() => {
    setCount?.(count)
    return () => setCount?.(0)
  }, [count, setCount])
  return (
    <AdvicePortal>
      <section aria-label="诊疗建议">
        <p>合成诊疗建议内容</p>
      </section>
    </AdvicePortal>
  )
}

async function renderDoctorShell(pendingCount = 0) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const rootRoute = createRootRoute({
    component: () => (
      <WebRuntimeProvider value={{ appearanceRoot: { current: null }, mode: 'standalone' }}>
        <AppearanceProvider
          appRootRef={{ current: null }}
          legacyFontSize="standard"
          legacyTheme="light"
          onSyncLegacyPreferences={vi.fn()}
        >
          <WorkspaceShell
            activeSection="consultation"
            locale="zh-CN"
            onLocaleChange={vi.fn()}
            onRoleChange={vi.fn()}
            onSignOut={vi.fn()}
            onThemeChange={vi.fn()}
            roleChangePending={false}
            session={doctorSession}
            signOutPending={false}
            theme="light"
          >
            <AdviceStubWithCount count={pendingCount} />
            <div>医生站中栏</div>
          </WorkspaceShell>
        </AppearanceProvider>
      </WebRuntimeProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/consultation'] }),
  })
  await router.load()
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('WorkspaceShell 医生站统一右栏响应式默认态', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('窄屏（<lg）默认收起右栏，避免遮挡中栏；点击展开后可打开', async () => {
    vi.stubGlobal('scrollTo', vi.fn())
    createViewportMediaController(true)
    const user = userEvent.setup()
    await renderDoctorShell()

    const rail = document.querySelector<HTMLElement>('aside[aria-label="诊疗建议侧栏"]')
    expect(rail).not.toBeNull()
    await waitFor(() => {
      expect(rail?.getAttribute('data-clinmesh-right-rail')).toBe('closed')
    })

    await user.click(screen.getByRole('button', { name: '展开临床助手' }))
    await waitFor(() => {
      expect(rail?.getAttribute('data-clinmesh-right-rail')).toBe('open')
    })
  })

  it('宽屏（>=lg）保持默认展开，未手动切换时缩窄至 <lg 自动收起', async () => {
    vi.stubGlobal('scrollTo', vi.fn())
    const viewport = createViewportMediaController(false)
    await renderDoctorShell()

    const rail = document.querySelector<HTMLElement>('aside[aria-label="诊疗建议侧栏"]')
    expect(rail).not.toBeNull()
    await waitFor(() => {
      expect(rail?.getAttribute('data-clinmesh-right-rail')).toBe('open')
    })

    act(() => {
      viewport.setNarrow(true)
    })
    await waitFor(() => {
      expect(rail?.getAttribute('data-clinmesh-right-rail')).toBe('closed')
    })
  })

  it('桌面壳层遵循 1030 布局：左上 Logo 集成展开/收起、用户菜单位于左下角、顶栏右侧呈现单段「临床助手」胶囊', async () => {
    vi.stubGlobal('scrollTo', vi.fn())
    createViewportMediaController(false)
    const user = userEvent.setup()
    await renderDoctorShell()

    const navRail = screen.getByRole('navigation', { name: '应用顶层空间导航' })
    const header = document.querySelector<HTMLElement>('header[data-cm="header"]')
    expect(header).not.toBeNull()

    // 左侧栏：Logo 集成展开/收起，移除重复设置与明暗按钮，用户菜单位于左下角
    expect(navRail.getAttribute('data-rail-mode')).toBe('rail')
    expect(navRail.querySelector('[data-cm="rail-user-menu"]')).not.toBeNull()
    expect(navRail.querySelector('[data-space="settings"]')).toBeNull()
    await user.click(screen.getByRole('button', { name: '展开左侧主导航栏' }))
    expect(navRail.getAttribute('data-rail-mode')).toBe('expanded')
    await user.click(screen.getByRole('button', { name: '收起左侧主导航栏' }))
    expect(navRail.getAttribute('data-rail-mode')).toBe('rail')

    // 顶栏右侧：显示单段「临床助手」胶囊，不再重复放用户菜单
    const headerTrigger = header!.querySelector<HTMLButtonElement>('[data-cm="header-assistant-trigger"]')
    expect(headerTrigger).not.toBeNull()
    expect(headerTrigger?.textContent).toContain('临床助手')
    expect(header!.querySelector('[data-cm="header-user-menu"]')).toBeNull()
  })

  it('医生站右栏使用 1030 单行双页签顶栏：展示待核对徽标、保持精准无障碍名并支持宽屏切换', async () => {
    vi.stubGlobal('scrollTo', vi.fn())
    createViewportMediaController(false)
    const user = userEvent.setup()
    await renderDoctorShell(3)

    const rail = document.querySelector<HTMLElement>('aside[aria-label="诊疗建议侧栏"]')
    expect(rail).not.toBeNull()
    await waitFor(() => {
      expect(screen.getByTestId('advice-rail-pending-count').textContent).toBe('3')
    })
    // 精准按钮无障碍名不受视觉数字徽标影响
    expect(screen.getByRole('button', { name: '诊疗建议' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '助手对话' })).toBeTruthy()

    // 宽屏阅读模式切换
    const wideToggle = screen.getByTestId('right-rail-wide-toggle')
    expect(rail?.getAttribute('data-wide')).toBe('false')
    await user.click(wideToggle)
    expect(rail?.getAttribute('data-wide')).toBe('true')
    await user.click(wideToggle)
    expect(rail?.getAttribute('data-wide')).toBe('false')
  })
})
