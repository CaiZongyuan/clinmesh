// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdvicePortal } from './advice-slot.tsx'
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

async function renderDoctorShell() {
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
            <AdvicePortal>
              <section aria-label="诊疗建议">
                <p>合成诊疗建议内容</p>
              </section>
            </AdvicePortal>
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
})
