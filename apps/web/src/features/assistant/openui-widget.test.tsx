// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { WIDGET_RUNTIME_VERSION } from '@clinmesh/contracts/artifacts'
import { OPENUI_LIBRARY_V1, OPENUI_LIBRARY_V2, OPENUI_LIBRARY_VERSION } from '@clinmesh/contracts/openui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OPENUI_CLINICAL_SCENARIOS } from '../../../../server/tests/fixtures/openui-scenarios.ts'
import { AssistantComposer } from './assistant-composer.tsx'
import { GenerativeWidgetCard } from './generative-widget.tsx'
import { checkOpenUiClientGuard, extractOpenUiTextSummary } from './openui/openui-guard.ts'
import { OpenUiErrorBoundary, OpenUiWidgetRenderer } from './openui/openui-renderer.tsx'
import {
  formatToolArgumentsForDetail,
  formatToolDisplayName,
  isPresentationToolName,
  summarizeToolArguments,
} from './tool-display-labels.ts'
import { isReadOnlyClinicalTool } from './work-process-block.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}

describe('OpenUI frontend renderer, 3 clinical scenarios, state isolation & fail-closed security', () => {
  it('renders all 3 synthetic clinical scenarios and performs reactive local state updates with ZERO network requests', async () => {
    const user = userEvent.setup()
    const fetchSpy = vi.fn(() => {
      throw new Error('OpenUI interactive controls must NEVER trigger network requests')
    })
    vi.stubGlobal('fetch', fetchSpy)

    // Scenario 1: Vital / Lab trend chart with Select + @Reset
    const vitalScenario = OPENUI_CLINICAL_SCENARIOS[0]!
    const { unmount: unmount1 } = render(
      <OpenUiWidgetRenderer
        callId={vitalScenario.callId}
        isStreaming={false}
        program={vitalScenario.program}
        sessionId="sess-vital"
        sources={vitalScenario.sources}
        title={vitalScenario.title}
        zh
      />,
    )
    expect(screen.getByText('近期血压与代谢监测趋势')).toBeTruthy()
    expect(screen.getByText('134')).toBeTruthy()
    expect(screen.getByText(/参考区间 90–140 mmHg/)).toBeTruthy()
    expect(screen.getByText(/11-05 · 11-12 · 11-19/)).toBeTruthy()

    // Switch Select range 30d -> 7d -> chart updates locally without network call
    await user.click(screen.getByRole('combobox', { name: '时间范围' }))
    await user.click(await screen.findByText('近 7 天'))
    await waitFor(() => {
      expect(screen.queryByText(/11-05/)).toBeNull()
      expect(screen.getByText('11-26 · 11-29 · 12-02')).toBeTruthy()
    })

    // Click @Reset button -> restores 30d series
    await user.click(screen.getByRole('button', { name: '恢复 30 天' }))
    await waitFor(() => {
      expect(screen.getByText(/11-05 · 11-12 · 11-19/)).toBeTruthy()
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    unmount1()

    // Scenario 2: Filterable & sortable lab comparison table with missing value "暂无记录"
    const labScenario = OPENUI_CLINICAL_SCENARIOS[1]!
    const { unmount: unmount2 } = render(
      <OpenUiWidgetRenderer
        callId={labScenario.callId}
        isStreaming={false}
        program={labScenario.program}
        sessionId="sess-lab"
        sources={labScenario.sources}
        title={labScenario.title}
        zh
      />,
    )
    expect(screen.getByText('近期检验结果对比表')).toBeTruthy()
    expect(screen.getByText(/当前显示 5 项检验指标/)).toBeTruthy()
    expect(screen.getAllByText('暂无记录').length).toBeGreaterThanOrEqual(2)

    // Filter by category Select ("炎症指标") -> narrows locally to 2 rows (hs-CRP + PCT)
    await user.click(screen.getByRole('combobox', { name: '检验类别' }))
    await user.click(await screen.findByText('炎症指标'))
    await waitFor(() => {
      expect(screen.getByText(/当前显示 2 项检验指标/)).toBeTruthy()
      expect(screen.getByText('降钙素原 (PCT)')).toBeTruthy()
      expect(screen.queryByText('白细胞计数 (WBC)')).toBeNull()
    })

    // Switch sort order Select ("最新值升序") locally without network calls
    await user.click(screen.getByRole('combobox', { name: '排序' }))
    await user.click(await screen.findByText('最新值升序'))

    // Toggle "仅看异常项" Checkbox -> narrows further to 1 abnormal inflammation row (hs-CRP)
    await user.click(screen.getByRole('checkbox', { name: '仅看异常项' }))
    await waitFor(() => {
      expect(screen.getByText(/当前显示 1 项检验指标/)).toBeTruthy()
      expect(screen.getByText('超敏 C 反应蛋白 (hs-CRP)')).toBeTruthy()
    })

    // Click @Reset button -> restores all 5 rows
    await user.click(screen.getByRole('button', { name: '重置筛选' }))
    await waitFor(() => {
      expect(screen.getByText(/当前显示 5 项检验指标/)).toBeTruthy()
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    unmount2()

    // Scenario 3: Follow-up timeline + scenario planner with explicit assumption warning & @Set/@Reset
    const followupScenario = OPENUI_CLINICAL_SCENARIOS[2]!
    const { unmount: unmount3 } = render(
      <OpenUiWidgetRenderer
        callId={followupScenario.callId}
        isStreaming={false}
        program={followupScenario.program}
        sessionId="sess-followup"
        sources={followupScenario.sources}
        title={followupScenario.title}
        zh
      />,
    )
    expect(screen.getByText('情景推演说明（非正式医嘱或预约）')).toBeTruthy()
    expect(screen.getByText(/若于 14 天后复诊/)).toBeTruthy()
    expect(screen.getByText('门诊初诊建立慢病随访')).toBeTruthy()

    // Adjust Slider value directly (14 -> 35) -> updates reactive text locally with zero network requests
    const sliderInput = screen.getByRole('slider')
    fireEvent.change(sliderInput, { target: { value: '35' } })
    await waitFor(() => {
      expect(screen.getByText(/若于 35 天后复诊/)).toBeTruthy()
      expect(screen.getByText(/并复查肝肾功能及 HbA1c/)).toBeTruthy()
    })

    // Click preset "常规 28 天" (@Set($days, 28)) -> updates derived recommendation locally
    await user.click(screen.getByRole('button', { name: '常规 28 天' }))
    await waitFor(() => {
      expect(screen.getByText(/若于 28 天后复诊/)).toBeTruthy()
      expect(screen.getByText(/并复查肝肾功能及 HbA1c/)).toBeTruthy()
    })

    // Click "重置默认" (@Reset($days)) -> restores 14 days
    await user.click(screen.getByRole('button', { name: '重置默认' }))
    await waitFor(() => {
      expect(screen.getByText(/若于 14 天后复诊/)).toBeTruthy()
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    unmount3()
  })

  it('isolates local reactive state strictly by sessionId + callId across sibling OpenUI widgets', async () => {
    const user = userEvent.setup()
    const followupScenario = OPENUI_CLINICAL_SCENARIOS[2]!

    render(
      <div>
        <div data-testid="widget-a">
          <OpenUiWidgetRenderer
            callId="call-a"
            isStreaming={false}
            program={followupScenario.program}
            sessionId="sess-1"
            sources={followupScenario.sources}
            title="视图 A"
            zh
          />
        </div>
        <div data-testid="widget-b">
          <OpenUiWidgetRenderer
            callId="call-b"
            isStreaming={false}
            program={followupScenario.program}
            sessionId="sess-1"
            sources={followupScenario.sources}
            title="视图 B"
            zh
          />
        </div>
      </div>,
    )

    const buttons28 = screen.getAllByRole('button', { name: '常规 28 天' })
    expect(buttons28).toHaveLength(2)
    await user.click(buttons28[0]!)

    await waitFor(() => {
      const boxA = screen.getByTestId('widget-a')
      const boxB = screen.getByTestId('widget-b')
      expect(boxA.textContent).toContain('若于 28 天后复诊')
      expect(boxB.textContent).toContain('若于 14 天后复诊')
    })
  })

  it('handles partial streaming gracefully and holds last valid tree across transient incomplete chunks', () => {
    const vitalScenario = OPENUI_CLINICAL_SCENARIOS[0]!
    const partialLines = vitalScenario.program.split('\n').slice(0, 6).join('\n')
    const { rerender } = render(
      <OpenUiWidgetRenderer
        callId="call-stream-1"
        isStreaming={true}
        program={partialLines}
        sessionId="sess-stream"
        sources={vitalScenario.sources}
        title={vitalScenario.title}
        zh
      />,
    )

    expect(screen.getByText('近期血压与代谢监测趋势')).toBeTruthy()
    expect(screen.getByText('134')).toBeTruthy()

    // Full completion switches cleanly to ready state without losing rendered content
    rerender(
      <OpenUiWidgetRenderer
        callId="call-stream-1"
        isStreaming={false}
        program={vitalScenario.program}
        sessionId="sess-stream"
        sources={vitalScenario.sources}
        title={vitalScenario.title}
        zh
      />,
    )
    expect(screen.getByText(/参考区间 90–140 mmHg/)).toBeTruthy()
  })

  it('fails closed on hostile OpenUI DSL and safely downgrades unsupported libraryVersion to plain-text summary', () => {
    const onRuntimeError = vi.fn()

    // 1. Hostile payload blocked before Renderer mounts
    const { rerender } = render(
      <OpenUiWidgetRenderer
        callId="call-hostile"
        isStreaming={false}
        onRuntimeError={onRuntimeError}
        program='root = Col([Button("外链", Action([@OpenUrl("https://evil.example")]))])'
        sessionId="sess-sec"
        sources={[]}
        title="恶意视图"
        zh
      />,
    )
    expect(screen.getByText(/智能视图安全与白名单校验未通过/)).toBeTruthy()
    expect(onRuntimeError).toHaveBeenCalled()

    // 2. Unsupported libraryVersion downgrades to plain-text summary without crashing
    const vitalScenario = OPENUI_CLINICAL_SCENARIOS[0]!
    rerender(
      <OpenUiWidgetRenderer
        callId="call-future-ver"
        isStreaming={false}
        libraryVersion="cm-openui-v99"
        onRuntimeError={onRuntimeError}
        program={vitalScenario.program}
        sessionId="sess-sec"
        sources={vitalScenario.sources}
        title={vitalScenario.title}
        zh
      />,
    )
    expect(screen.getByText(/不兼容的智能视图组件库版本/)).toBeTruthy()
    expect(screen.getByText(/近期血压与代谢监测趋势/)).toBeTruthy()

    const guardRes = checkOpenUiClientGuard('root = Col([HtmlView("<b>x</b>")])', { mode: 'final' })
    expect(guardRes.ok).toBe(false)

    // Parity checks: fence bypass, framing marker, arbitrary action object, nested @Each, __proto__, non-Col root
    expect(checkOpenUiClientGuard('```openui\nroot = Col([Text("x")])\n```', { mode: 'final' }).issues.some(i => i.code === 'forbidden-markdown-fence')).toBe(true)
    expect(checkOpenUiClientGuard('root = Col([Text("a\n]]>openui:content")])', { mode: 'final' }).issues.some(i => i.code === 'forbidden-framing-marker')).toBe(true)
    expect(checkOpenUiClientGuard('root = Col([Button("x", {type: "custom_host"})])', { mode: 'final' }).issues.some(i => i.code === 'forbidden-action-object')).toBe(true)
    expect(checkOpenUiClientGuard('root = Col([@Each([1], "x", Col([@Each([2], "y", Text("n"))]))])', { mode: 'final' }).issues.some(i => i.code === 'nested-each-forbidden')).toBe(true)
    expect(checkOpenUiClientGuard('obj = {a: 1}\nroot = Col([Text(obj.__proto__)])', { mode: 'final' }).issues.some(i => i.code === 'forbidden-member-access')).toBe(true)
    expect(checkOpenUiClientGuard('root = Card("t", [Text("b")])', { mode: 'final' }).issues.some(i => i.code === 'invalid-root-component')).toBe(true)

    // Dynamic invalid enum/prop values and object-valued Table cell degrade safely without crashing
    rerender(
      <OpenUiWidgetRenderer
        callId="call-dynamic-fallback"
        isStreaming={false}
        onRuntimeError={onRuntimeError}
        program={[
          '$tone = "badtone"',
          '$kind = "unknown-chart-kind"',
          'rows = [{item: {nested: 1}, val: 12}]',
          'root = Col([Callout("提示", "内容", $tone), Badge("标签", $tone), Chart("未知图表", $kind, ["A"], [{name: "S", values: [1]}]), Table([{key: "item", label: "项目"}, {key: "val", label: "值"}], rows)])',
        ].join('\n')}
        sessionId="sess-sec"
        sources={[]}
        title="动态降级视图"
        zh
      />,
    )
    expect(screen.getByText('提示')).toBeTruthy()
    expect(screen.getByText('暂无记录')).toBeTruthy()

    const summary = extractOpenUiTextSummary(vitalScenario.program, vitalScenario.title, vitalScenario.sources, true)
    expect(summary).toContain('近期血压与代谢监测趋势')
    expect(summary).toContain('门诊随访诊室血压')
    expect(summary).toContain('非正式医嘱或处方')
  })

  it('isolates unexpected child render exceptions via OpenUiErrorBoundary and recovers on resetKey change', () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onError = vi.fn()
    function Boom({ shouldThrow }: { shouldThrow: boolean }): React.JSX.Element {
      if (shouldThrow) throw new Error('Simulated OpenUI render crash')
      return <div>OpenUI recovered cleanly</div>
    }

    const { container, rerender } = render(
      <OpenUiErrorBoundary onError={onError} resetKey="k1" zh>
        <Boom shouldThrow={true} />
      </OpenUiErrorBoundary>,
    )
    expect(container.querySelector('[data-cm-openui-state="render-error"]')).not.toBeNull()
    expect(screen.getByText('Simulated OpenUI render crash')).toBeTruthy()
    expect(onError).toHaveBeenCalledWith('Simulated OpenUI render crash')

    rerender(
      <OpenUiErrorBoundary onError={onError} resetKey="k2" zh>
        <Boom shouldThrow={false} />
      </OpenUiErrorBoundary>,
    )
    expect(screen.getByText('OpenUI recovered cleanly')).toBeTruthy()
    consoleErrSpy.mockRestore()
  })

  it('renders GenerativeWidgetCard for OpenUI without HTML promote/export buttons, supports Copy Summary, and preserves readonly-summary when presentationEnabled is false', async () => {
    const user = userEvent.setup()
    const vitalScenario = OPENUI_CLINICAL_SCENARIOS[0]!
    const writeText = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
      if (url.pathname === `/api/agents/sessions/asess-openui/widgets/${vitalScenario.callId}`) {
        return new Response(JSON.stringify({
          sessionId: 'asess-openui',
          callId: vitalScenario.callId,
          title: vitalScenario.title,
          format: 'openui',
          html: '',
          program: vitalScenario.program,
          libraryVersion: OPENUI_LIBRARY_VERSION,
          runtimeVersion: WIDGET_RUNTIME_VERSION,
          contentBytes: vitalScenario.program.length,
          sources: vitalScenario.sources,
          status: 'ready',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`)
    }))

    renderWithQuery(
      <GenerativeWidgetCard
        block={{
          type: 'widget',
          callId: vitalScenario.callId,
          title: vitalScenario.title,
          status: 'ready',
          format: 'openui',
          libraryVersion: OPENUI_LIBRARY_VERSION,
          runtimeVersion: WIDGET_RUNTIME_VERSION,
          revision: vitalScenario.program.length,
          contentRef: `/api/agents/sessions/asess-openui/widgets/${vitalScenario.callId}`,
          contentBytes: vitalScenario.program.length,
          sources: [...vitalScenario.sources],
        }}
        presentationEnabled={true}
        sessionId="asess-openui"
        zh
      />,
    )

    await screen.findByText('134')
    // Q12 honest boundary: OpenUI card NEVER shows HTML Save Artifact or Offline HTML Export buttons
    expect(screen.queryByRole('button', { name: /保存为产物/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /离线导出单文件 HTML/ })).toBeNull()

    // Copy summary button copies structured plain-text summary
    await user.click(screen.getByTestId('openui-copy-summary-btn'))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    expect(writeText.mock.calls[0]?.[0]).toContain('近期血压与代谢监测趋势')
    expect(writeText.mock.calls[0]?.[0]).toContain('非正式医嘱或处方')

    // presentationEnabled={false}: ready card stays readonly-summary & streaming card NEVER mounts OpenUI renderer or fetches
    cleanup()
    const disabledFetchSpy = vi.fn(() => {
      throw new Error('Disabled presentation must NOT fetch widget content')
    })
    vi.stubGlobal('fetch', disabledFetchSpy)

    const { container: readyDisabledContainer } = renderWithQuery(
      <GenerativeWidgetCard
        block={{
          type: 'widget',
          callId: 'call-disabled-ready',
          title: vitalScenario.title,
          status: 'ready',
          format: 'openui',
          libraryVersion: OPENUI_LIBRARY_VERSION,
          runtimeVersion: WIDGET_RUNTIME_VERSION,
          revision: 1,
          contentRef: '/api/agents/sessions/asess-off/widgets/call-disabled-ready',
          contentBytes: 120,
          sources: [],
        }}
        presentationEnabled={false}
        sessionId="asess-off"
        zh
      />,
    )
    expect(readyDisabledContainer.querySelector('[data-cm-widget-card="readonly-summary"]')).not.toBeNull()
    expect(readyDisabledContainer.querySelector('[data-cm-openui-root]')).toBeNull()
    expect(disabledFetchSpy).not.toHaveBeenCalled()

    const { container: streamDisabledContainer } = renderWithQuery(
      <GenerativeWidgetCard
        block={{
          type: 'widget',
          callId: 'call-disabled-stream',
          title: vitalScenario.title,
          status: 'streaming',
          format: 'openui',
          libraryVersion: OPENUI_LIBRARY_VERSION,
          runtimeVersion: WIDGET_RUNTIME_VERSION,
          revision: 1,
          previewProgram: vitalScenario.program,
          sources: [],
        }}
        presentationEnabled={false}
        sessionId="asess-off"
        zh
      />,
    )
    expect(streamDisabledContainer.querySelector('[data-cm-openui-root]')).toBeNull()
    expect(disabledFetchSpy).not.toHaveBeenCalled()
  })

  it('registers show_openui_widget Intelligence UI labels, argument folding, and relocates visualization controls into the Thinking popover', async () => {
    expect(isPresentationToolName('show_openui_widget')).toBe(true)
    expect(isReadOnlyClinicalTool('show_openui_widget')).toBe(false)
    expect(formatToolDisplayName('show_openui_widget', true)).toBe('生成智能视图')
    expect(formatToolDisplayName('show_openui_widget', false)).toBe('Render Intelligence UI')

    const bigProgram = `root = Col([Text("${'血压趋势'.repeat(400)}")])`
    const argsJson = JSON.stringify({ title: '血压趋势图', program: bigProgram })
    expect(summarizeToolArguments('show_openui_widget', argsJson, true)).toContain('智能视图')
    expect(summarizeToolArguments('show_openui_widget', argsJson, true)).not.toContain('OpenUI')
    const folded = formatToolArgumentsForDetail('show_openui_widget', argsJson, true)
    expect(folded).toContain('已折叠展示载荷')
    expect(folded.length).toBeLessThan(bigProgram.length)

    // Composer toolbar stays decluttered; visualization controls live inside the Thinking popover
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      stt: { available: false, provider: null, mode: 'browser' },
      tts: { available: false, provider: null },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const user = userEvent.setup()
    const onChangeGenUiMode = vi.fn()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const makeComposer = (presentationEnabled: boolean) => (
      <QueryClientProvider client={queryClient}>
        <AssistantComposer
          attachedEntities={[]}
          catalog={undefined}
          catalogFetching={false}
          clinicalEntities={[]}
          contextInspectorOpen={false}
          genUiMode="auto"
          isRunning={false}
          onAttachEntity={vi.fn()}
          onChange={vi.fn()}
          onChangeGenUiMode={onChangeGenUiMode}
          onClearQuote={vi.fn()}
          onCompact={vi.fn()}
          onExport={vi.fn()}
          onOpenContextInspector={vi.fn()}
          onOpenInstructions={vi.fn()}
          onOpenSideChat={vi.fn()}
          onRecallQueuedInput={vi.fn()}
          onRefreshCatalog={vi.fn()}
          onRemoveEntity={vi.fn()}
          onReset={vi.fn()}
          onSend={vi.fn()}
          onStop={vi.fn()}
          onTogglePresentation={vi.fn()}
          presentationEnabled={presentationEnabled}
          queuedInputs={[]}
          quotedText={null}
          recallPending={false}
          sendPending={false}
          stopPending={false}
          value=""
          zh
        />
      </QueryClientProvider>
    )
    const { rerender } = render(makeComposer(false))
    // Neither presentation switch nor mode picker clutters the composer bar before opening the popover
    expect(screen.queryByTestId('assistant-presentation-toggle')).toBeNull()
    expect(screen.queryByTestId('assistant-genui-mode-toggle')).toBeNull()

    await user.click(screen.getByTestId('assistant-thinking-picker-trigger'))
    expect(screen.getByTestId('assistant-presentation-toggle')).toBeTruthy()
    expect(screen.queryByTestId('assistant-genui-mode-toggle')).toBeNull()

    rerender(makeComposer(true))
    const modeControl = screen.getByTestId('assistant-genui-mode-toggle')
    expect(modeControl.getAttribute('data-genui-mode')).toBe('auto')
    // No technical "OpenUI" jargon exposed to users
    expect(modeControl.textContent).not.toContain('OpenUI')
    await user.click(screen.getByRole('button', { name: '智能视图' }))
    expect(onChangeGenUiMode).toHaveBeenCalledWith('openui')
    await user.click(screen.getByRole('button', { name: '交互画布' }))
    expect(onChangeGenUiMode).toHaveBeenCalledWith('html')
  })

  it('renders all cm-openui-v2 components (Tabs, Accordion, Progress, KeyValue, List, EvidenceCard, Pie/Doughnut Chart, NavButton, prefill-only AskAssistantButton) and rejects v2 nodes under cm-openui-v1', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()
    const onAskAssistant = vi.fn()

    const v2Program = [
      'root = Col([tabs, acc, prog, kv, list, ev, pieChart, actions], "md")',
      '$tab = "one"',
      'tabs = Tabs([t1, t2], $tab, "line")',
      't1 = TabItem("one", "概览页", [Text("第一页内容")], "主")',
      't2 = TabItem("two", "详情页", [Text("第二页内容")])',
      'acc = Accordion([a1], ["k1"], false)',
      'a1 = AccordionItem("k1", "临床监测要点", [Text("每 3 个月复查")], "G3a", "重点")',
      'prog = Progress("HbA1c 达标率", 72, 100, "72%", "success", "n = 100")',
      'kv = KeyValue([{label: "随访方案", value: "3 个月复诊"}, {label: "UACR", value: null, unit: "mg/g"}], 2, true)',
      'list = List([{title: "核对血钾", subtitle: "警惕 > 5.0", badge: "必查", tone: "warning"}], "空", true)',
      'ev = EvidenceCard("KDIGO 2024 建议", "KDIGO 2024", "建议评估 SGLT2i 心肾保护获益。", "intl-guideline", "1A", {population: "T2DM+CKD", intervention: "SGLT2i"}, "Ch.4", "exploratory-research")',
      'pieChart = Chart("分层构成", "doughnut", ["低危", "高危"], [{name: "例数", values: [60, 40]}], "例")',
      'actions = Row([nav, ask], "sm", true)',
      'nav = NavButton("打开数据工作室", "/data", "outline")',
      'ask = AskAssistantButton("预填随访问题", "请为我总结复诊要点", "secondary")',
    ].join('\n')

    const { container, rerender } = render(
      <OpenUiWidgetRenderer
        callId="call-v2-full"
        isStreaming={false}
        libraryVersion={OPENUI_LIBRARY_V2}
        onAskAssistant={onAskAssistant}
        onNavigate={onNavigate}
        program={v2Program}
        sessionId="sess-v2"
        sources={[]}
        title="OpenUI v2 全量组件验证"
        zh
      />,
    )

    expect(container.querySelector('[data-cm-openui-node="Tabs"]')).not.toBeNull()
    expect(container.querySelector('[data-cm-openui-node="Accordion"]')).not.toBeNull()
    expect(container.querySelector('[data-cm-openui-node="Progress"]')).not.toBeNull()
    expect(container.querySelector('[data-cm-openui-node="KeyValue"]')).not.toBeNull()
    expect(container.querySelector('[data-cm-openui-node="List"]')).not.toBeNull()
    expect(container.querySelector('[data-cm-openui-node="EvidenceCard"]')).not.toBeNull()
    expect(container.querySelector('[data-cm-openui-chart="doughnut"]')).not.toBeNull()
    expect(screen.getByText('第一页内容')).toBeTruthy()
    expect(screen.getByText('暂无记录')).toBeTruthy()
    expect(screen.getByText('探索性科研层 · 不改写临床规则')).toBeTruthy()

    // Safe NavButton triggers onNavigate with allowlisted internal path
    await user.click(screen.getByRole('button', { name: /打开数据工作室/ }))
    expect(onNavigate).toHaveBeenCalledWith('/data')

    // Safe AskAssistantButton triggers prefill callback with validated prompt
    await user.click(screen.getByRole('button', { name: /预填随访问题/ }))
    expect(onAskAssistant).toHaveBeenCalledWith('请为我总结复诊要点')

    // Same v2 program is blocked fail-closed when rendered under cm-openui-v1
    rerender(
      <OpenUiWidgetRenderer
        callId="call-v1-rejects-v2"
        isStreaming={false}
        libraryVersion={OPENUI_LIBRARY_V1}
        program={v2Program}
        sessionId="sess-v2"
        sources={[]}
        title="v1 版本隔离校验"
        zh
      />,
    )
    expect(container.querySelector('[data-cm-openui-state="guard-rejected"]')).not.toBeNull()

    // Client guard rejects hostile NavButton /api/* path even in v2
    expect(
      checkOpenUiClientGuard('root = Col([NavButton("越权", "/api/his/orders")])', {
        mode: 'final',
        libraryVersion: OPENUI_LIBRARY_V2,
      }).issues.some(i => i.code === 'invalid-nav-path'),
    ).toBe(true)
  })
})
