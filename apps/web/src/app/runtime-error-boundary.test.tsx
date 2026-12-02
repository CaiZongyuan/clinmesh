// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryHistory } from '@tanstack/react-router'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RuntimeErrorBoundary, SectionErrorBoundary } from './runtime-error-boundary.tsx'
import { createWebRouter, WebApp, type WebRuntimeOptions } from './web-app.tsx'

describe('RuntimeErrorBoundary', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows a localized fallback and remounts the application subtree on retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    localStorage.setItem('clinmesh.preferences:v1', JSON.stringify({
      locale: 'zh-CN',
      theme: 'system',
    }))
    let shouldFail = true
    function RecoverableApplication() {
      if (shouldFail) {
        throw new Error('private render failure detail')
      }
      return <p>应用已恢复</p>
    }

    render(
      <RuntimeErrorBoundary>
        <RecoverableApplication />
      </RuntimeErrorBoundary>,
    )

    expect(screen.getByRole('alert').textContent).toContain('工作台发生错误')
    shouldFail = false
    await userEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(screen.getByText('应用已恢复')).toBeTruthy()
  })

  it('catches an error thrown while composing the production Web application', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const runtime = Object.defineProperty({}, 'apiBasePath', {
      get() {
        throw new Error('private WebApp composition detail')
      },
    }) as WebRuntimeOptions

    render(<WebApp runtime={runtime} />)

    expect(screen.getByRole('alert').textContent).toContain('工作台发生错误')
  })

  it('recovers a production route failure without exposing the original error', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rootRoute = createWebRouter().routeTree
    const originalComponent = rootRoute.options.component
    if (originalComponent === undefined) throw new Error('The production root route needs a component')
    let shouldFail = true
    function RecoverableRoute() {
      if (shouldFail) throw new Error('private route failure detail')
      return <p>岗位页面已恢复</p>
    }
    rootRoute.update({ component: RecoverableRoute })

    try {
      render(<WebApp history={createMemoryHistory({ initialEntries: ['/'] })} />)

      expect((await screen.findByRole('alert')).textContent).toContain('工作台发生错误')
      expect(screen.queryByText('private route failure detail')).toBeNull()
      expect(screen.queryByText('Show Error')).toBeNull()
      shouldFail = false
      await userEvent.click(screen.getByRole('button', { name: '重试' }))
      expect(await screen.findByText('岗位页面已恢复')).toBeTruthy()
    } finally {
      rootRoute.update({ component: originalComponent })
    }
  })

  it('isolates sidebar and chart failures via SectionErrorBoundary without losing primary medical record state', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let sidebarBroken = true
    let widgetBroken = true

    function SidebarContent() {
      if (sidebarBroken) throw new Error('private assistant sidebar crash')
      return <p>临床助手已恢复</p>
    }

    function ChartWidget() {
      if (widgetBroken) throw new Error('private chart render crash')
      return <p>趋势图表已恢复</p>
    }

    function ClinicalWorkbenchHarness() {
      const [recordDraft, setRecordDraft] = useState('患者主诉胸痛 2 小时')
      const [widgetKey, setWidgetKey] = useState('case-1')
      const [overlayOpen, setOverlayOpen] = useState(true)
      return (
        <div>
          <main>
            <label htmlFor="medical-record-draft">病历草稿</label>
            <input
              id="medical-record-draft"
              onChange={event => setRecordDraft(event.currentTarget.value)}
              value={recordDraft}
            />
            <button onClick={() => setWidgetKey('case-2')} type="button">切换病例</button>
            <SectionErrorBoundary
              locale="zh-CN"
              resetKey={widgetKey}
              sectionLabel="模型用量图表"
              testId="chart-boundary"
              variant="inline"
            >
              <ChartWidget />
            </SectionErrorBoundary>
          </main>
          <SectionErrorBoundary
            agentHidden
            locale="zh-CN"
            sectionLabel="临床助手侧栏"
            testId="sidebar-boundary"
            variant="panel"
          >
            <SidebarContent />
          </SectionErrorBoundary>
          {overlayOpen ? (
            <SectionErrorBoundary
              agentHidden
              locale="zh-CN"
              onDismiss={() => setOverlayOpen(false)}
              sectionLabel="上下文检查器"
              testId="overlay-boundary"
              variant="inline"
            >
              <SidebarContent />
            </SectionErrorBoundary>
          ) : null}
        </div>
      )
    }

    render(<ClinicalWorkbenchHarness />)

    // Primary medical record remains intact and editable despite sibling failures
    const draftInput = screen.getByLabelText('病历草稿') as HTMLInputElement
    expect(draftInput.value).toBe('患者主诉胸痛 2 小时')
    fireEvent.change(draftInput, { target: { value: '患者主诉胸痛 2 小时，伴出汗' } })
    expect(draftInput.value).toBe('患者主诉胸痛 2 小时，伴出汗')

    // Local boundaries isolate errors without leaking private details, and assistant boundaries preserve data-agent-hidden
    const sidebarBoundary = screen.getByTestId('sidebar-boundary')
    const chartBoundary = screen.getByTestId('chart-boundary')
    const overlayBoundary = screen.getByTestId('overlay-boundary')
    expect(sidebarBoundary.hasAttribute('data-agent-hidden')).toBe(true)
    expect(overlayBoundary.hasAttribute('data-agent-hidden')).toBe(true)
    expect(chartBoundary.hasAttribute('data-agent-hidden')).toBe(false)
    expect(sidebarBoundary.textContent).toContain('临床助手侧栏发生渲染异常')
    expect(chartBoundary.textContent).toContain('模型用量图表发生渲染异常')
    expect(screen.queryByText(/private assistant sidebar crash/)).toBeNull()
    expect(screen.queryByText(/private chart render crash/)).toBeNull()

    // Overlay fallback can be dismissed without losing workbench state
    await userEvent.click(overlayBoundary.querySelectorAll('button')[1]!)
    expect(screen.queryByTestId('overlay-boundary')).toBeNull()
    expect((screen.getByLabelText('病历草稿') as HTMLInputElement).value).toBe('患者主诉胸痛 2 小时，伴出汗')

    // Local retry recovers only the sidebar while preserving unsaved draft
    sidebarBroken = false
    await userEvent.click(sidebarBoundary.querySelector('button')!)
    expect(screen.getByText('临床助手已恢复')).toBeTruthy()
    expect((screen.getByLabelText('病历草稿') as HTMLInputElement).value).toBe('患者主诉胸痛 2 小时，伴出汗')

    // Changing resetKey recovers the inline chart boundary automatically
    widgetBroken = false
    await userEvent.click(screen.getByRole('button', { name: '切换病例' }))
    expect(screen.getByText('趋势图表已恢复')).toBeTruthy()
  })
})
