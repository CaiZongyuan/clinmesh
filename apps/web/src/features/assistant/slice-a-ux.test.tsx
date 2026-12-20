// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  deriveAgentSessionCareSetting,
  resolveAccessibleDoctorSessionRoles,
  type AgentContentBlock,
  type AgentSessionDetail,
  type AgentSessionMessage,
  type AgentSessionSummary,
  type ModelCallSummary,
} from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { toAgentHisToolName } from '@clinmesh/contracts/agent-capabilities'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildGroupedSessionSections,
  ChatSessionList,
  resolveVisibleChatTabs,
} from '../../shell/spaces/chat-session-list.tsx'
import { ChatSpace, collectSessionArtifacts } from '../../shell/spaces/chat-space.tsx'
import { AgentContentRenderer } from './agent-content-renderer.tsx'
import { agentQueryKeys } from './agent-query-keys.ts'
import { shouldPlaySoundCue } from './assistant-sound-cues.ts'
import {
  canClaimScrollOwner,
  shouldTripRevealCircuit,
} from './assistant-stream-motion.ts'
import {
  AssistantTurnNav,
  AssistantTurnView,
  PendingUiBridgeBanner,
} from './assistant-turn-components.tsx'
import {
  DEFAULT_LLM_SETTINGS,
  readLlmSettings,
  useLlmSettings,
  writeLlmSettings,
} from '../../shell/llm-settings-storage.ts'
import { AssistantPreferencesMenu } from './assistant-preferences-menu.tsx'
import {
  resetAssistantUxPreferences,
  setReasoningDisplayPreference,
  setShowLiveThinkingPreference,
  updateAssistantUxPreferences,
  useAssistantUxPreferences,
  readAssistantUxPreferences,
} from './assistant-ux-storage.ts'
import {
  AssistantWaitingLine,
  extractLiveThinkingPhrase,
} from './assistant-waiting-line.tsx'
import { ContextCompositionBar } from './context-composition-bar.tsx'
import { ContextOccupancyRing } from './context-occupancy-ring.tsx'
import {
  formatToolArgumentsForDetail,
  formatToolDisplayName,
  summarizeToolArguments,
} from './tool-display-labels.ts'
import {
  coalesceReadOnlyToolBlocks,
  WorkProcessBlock,
} from './work-process-block.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  resetAssistantUxPreferences()
  writeLlmSettings(DEFAULT_LLM_SETTINGS)
})

describe('Slice A Assistant UX & Motion Foundation', () => {
  it('maps hisOperationCatalog tools and folds huge widget HTML payloads cleanly', () => {
    const sampleOp = hisOperationCatalog[0]!
    const toolName = toAgentHisToolName(sampleOp.id)
    const label = formatToolDisplayName(toolName, true)
    expect(label).not.toBe(toolName)
    expect(label.length).toBeGreaterThan(2)

    expect(formatToolDisplayName('show_widget', true)).toBe('生成对话内交互视图')
    const bigHtml = `<div>${'x'.repeat(2_048)}</div>`
    const argsJson = JSON.stringify({ title: '近三次肌酐趋势', html: bigHtml })
    const summary = summarizeToolArguments('show_widget', argsJson, true)
    expect(summary).toContain('近三次肌酐趋势')
    expect(summary).toContain('KiB')

    const detail = formatToolArgumentsForDetail('show_widget', argsJson, true)
    expect(detail).toContain('已折叠展示载荷')
    expect(detail.length).toBeLessThan(bigHtml.length)
  })

  it('shows compact 2-line stepped reasoning window while streaming and expands on click', () => {
    render(
      <WorkProcessBlock
        reasoningDisplay="stepped"
        startedAtIso={new Date().toISOString()}
        streaming
        thinkingBlocks={[
          {
            type: 'thinking',
            thinking: '第一步：核查分诊生命体征\n第二步：对比肌钙蛋白趋势\n第三步：核对青霉素过敏史',
          },
        ]}
        toolBlocks={[]}
        zh
      />,
    )

    const stepped = screen.getByTestId('assistant-thinking-stepped-window')
    expect(stepped.textContent).toContain('第二步：对比肌钙蛋白趋势')
    expect(stepped.textContent).toContain('第三步：核对青霉素过敏史')
    expect(stepped.textContent).not.toContain('第一步')

    fireEvent.click(stepped)
    expect(screen.getByText(/第一步：核查分诊生命体征/)).toBeTruthy()
  })

  it('renders ordered segments via AgentContentRenderer preserving text -> process -> text order', () => {
    const blocks: AgentContentBlock[] = [
      { type: 'text', text: '前置说明段落' },
      {
        type: 'tool-call',
        callId: 'c1',
        name: 'macro_clinical_briefing',
        argumentsJson: '{}',
        status: 'done',
      },
      { type: 'text', text: '后置结论段落' },
    ]
    const { container } = render(
      <AgentContentRenderer
        blocks={blocks}
        messageId="msg-order-1"
        reasoningDisplay="stepped"
        showLiveThinking
        startedAtIso={new Date().toISOString()}
        streamReveal={false}
        streaming={false}
        zh
      />,
    )
    const fullText = container.textContent ?? ''
    expect(fullText.indexOf('前置说明段落')).toBeLessThan(fullText.indexOf('已执行 1 项临床步骤'))
    expect(fullText.indexOf('已执行 1 项临床步骤')).toBeLessThan(fullText.indexOf('后置结论段落'))
  })

  it('renders 8 descending context categories with remaining pinned last and surfaces quick compact >= 75%', () => {
    const call: ModelCallSummary = {
      id: 'call-1',
      seq: 1,
      purpose: 'TURN',
      provider: 'mock',
      model: 'mock-model',
      contextWindow: 100_000,
      maxOutputTokens: 4_096,
      startedAt: '2026-11-29T00:00:00.000Z',
      endedAt: '2026-11-29T00:00:01.000Z',
      durationMs: 1_000,
      status: 'COMPLETED',
      usage: {
        promptTokens: 80_000,
        inputTokens: 80_000,
        outputTokens: 500,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        totalTokens: 80_500,
        source: 'PROVIDER',
      },
      estimate: {
        byKind: {
          INSTRUCTIONS: 5_000,
          CLINICAL_CONTEXT: 12_000,
          COMPACTED_SUMMARY: 3_000,
          TOOL_DEFINITION: 8_000,
          USER_MESSAGE: 10_000,
          ASSISTANT_MESSAGE: 15_000,
          REASONING: 6_000,
          TOOL_CALL: 4_000,
          TOOL_RESULT: 17_000,
        },
        inputTokens: 80_000,
        outputTokens: 500,
        excludedTokens: 0,
      },
      includedCount: 10,
      excludedCount: 0,
      responseToolNames: [],
      hasDetail: true,
    }

    render(<ContextCompositionBar call={call} zh />)
    const items = screen.getAllByTestId('context-composition-segment')
    expect(items).toHaveLength(9) // 8 used categories + remaining
    expect(items[0]?.getAttribute('data-segment-key')).toBe('messages')
    expect(items[1]?.getAttribute('data-segment-key')).toBe('tool_results')
    expect(items[items.length - 1]?.getAttribute('data-segment-key')).toBe('remaining')

    const onCompact = vi.fn()
    render(
      <ContextOccupancyRing
        latestCall={call}
        onCompact={onCompact}
        onToggle={vi.fn()}
        open={false}
        zh
      />,
    )
    const compactBtn = screen.getByTestId('context-quick-compact-btn')
    fireEvent.click(compactBtn)
    expect(onCompact).toHaveBeenCalledTimes(1)
  })

  it('renders PendingUiBridgeBanner in /chat and AssistantTurnNav for >= 2 turns', () => {
    const onJump = vi.fn()
    render(
      <>
        <PendingUiBridgeBanner
          onJumpToWorkbench={onJump}
          requests={[
            {
              requestId: 'req-1',
              taskId: 1,
              callId: 'c1',
              action: 'navigate',
              payloadJson: '{}',
              createdAt: '2026-11-29T00:00:00.000Z',
              expiresAt: '2026-11-29T00:01:00.000Z',
            },
          ]}
          zh
        />
        <AssistantTurnNav
          onJumpToTurn={vi.fn()}
          turns={[
            { id: 'u1', index: 1, preview: '查看检验趋势' },
            { id: 'u2', index: 2, preview: '核对用药过敏' },
          ]}
          zh
        />
      </>,
    )

    fireEvent.click(screen.getByTestId('chat-jump-to-workbench-btn'))
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('assistant-turn-nav-trigger')).toBeTruthy()
  })

  it('persists assistant UX preferences and evaluates sound cue mode safely', () => {
    const updated = updateAssistantUxPreferences({
      reasoningDisplay: 'continuous',
      soundCueMode: 'always',
      messageEnter: 'flight',
    })
    expect(updated.reasoningDisplay).toBe('continuous')
    expect(readAssistantUxPreferences().messageEnter).toBe('flight')
    expect(shouldPlaySoundCue('off')).toBe(false)
    expect(shouldPlaySoundCue('always')).toBe(true)
  })

  it('auto-collapses long user turns and supports inline edit-and-branch submission', () => {
    const longLines = Array.from({ length: 14 }, (_, idx) => `主诉与病史要点第 ${idx + 1} 条：胸闷伴气促，既往高血压病史。`).join('\n')
    const userMessage: AgentSessionMessage = {
      id: 'user-long-1',
      entryId: 10,
      role: 'user',
      createdAt: '2026-11-30T01:00:00.000Z',
      blocks: [{ type: 'text', text: longLines }],
      stopReason: null,
      errorMessage: null,
      streaming: false,
    }
    const onSubmitInlineEdit = vi.fn()

    render(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant={false}
        isRunning={false}
        message={userMessage}
        onForkAtEntry={vi.fn()}
        onInspectCall={vi.fn()}
        onQuoteText={vi.fn()}
        onRetry={vi.fn()}
        onSideChatQuote={vi.fn()}
        onSubmitInlineEdit={onSubmitInlineEdit}
        retryPending={false}
        showLiveThinking
        zh
      />,
    )

    const expandToggle = screen.getByTestId('assistant-user-expand-toggle')
    expect(expandToggle.textContent).toContain('展开全文')
    fireEvent.click(expandToggle)
    expect(screen.getByTestId('assistant-user-expand-toggle').textContent).toContain('收起')

    fireEvent.click(screen.getByTestId('assistant-edit-branch-btn'))
    const inlineInput = screen.getByTestId('assistant-inline-editor-input')
    fireEvent.change(inlineInput, { target: { value: '请重新梳理近 24 小时心肌标志物变化' } })
    fireEvent.click(screen.getByTestId('assistant-inline-editor-save'))

    expect(onSubmitInlineEdit).toHaveBeenCalledTimes(1)
    expect(onSubmitInlineEdit).toHaveBeenCalledWith(userMessage, '请重新梳理近 24 小时心肌标志物变化')
  })

  it.each(['user', 'assistant'] as const)('只读历史 %s 消息保留正文且不提供继续、侧问或分支操作', role => {
    render(<AssistantTurnView
      message={{ id: 'readonly-history', entryId: 100, role, createdAt: '2026-12-10T00:00:00.000Z',
        blocks: [{ type: 'text', text: '可读取的合成历史' }], stopReason: 'stop', errorMessage: null, streaming: false }}
      isLatestAssistant isRunning={false} isEditingBranch={false} canRetry retryPending={false} forkPending={false} showLiveThinking={false}
      readOnly onRetry={vi.fn()} onInspectCall={vi.fn()} onQuoteText={vi.fn()} onSideChatQuote={vi.fn()}
      onForkAtEntry={vi.fn()} onEditAndBranch={vi.fn()} onSubmitInlineEdit={vi.fn()} zh
    />)
    expect(screen.getByText('可读取的合成历史')).toBeTruthy()
    expect(screen.queryByTestId('assistant-edit-branch-btn')).toBeNull()
    expect(screen.queryByTestId('assistant-fork-turn')).toBeNull()
    expect(screen.queryByTestId('assistant-side-reply')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试最新问题' })).toBeNull()
  })

  it('coalesces consecutive real HIS catalog read-only tool calls into a single ×N expandable row', () => {
    const realReadOp = hisOperationCatalog.find(op => op.risk === 'read')!
    const realWriteOp = hisOperationCatalog.find(op => op.risk !== 'read')!
    const readToolName = toAgentHisToolName(realReadOp.id)
    const writeToolName = toAgentHisToolName(realWriteOp.id)

    const toolBlocks: Array<Extract<AgentContentBlock, { type: 'tool-call' }>> = [
      { type: 'tool-call', callId: 'c1', name: readToolName, argumentsJson: '{"page":1}', status: 'done', output: 'ok-1' },
      { type: 'tool-call', callId: 'c2', name: readToolName, argumentsJson: '{"page":2}', status: 'done', output: 'ok-2' },
      { type: 'tool-call', callId: 'c3', name: readToolName, argumentsJson: '{"page":3}', status: 'done', output: 'ok-3' },
      { type: 'tool-call', callId: 'c4', name: writeToolName, argumentsJson: '{}', status: 'done', output: 'created' },
    ]

    const coalesced = coalesceReadOnlyToolBlocks(toolBlocks)
    expect(coalesced).toHaveLength(2)
    expect(coalesced[0]?.kind).toBe('group')
    expect(coalesced[1]?.kind).toBe('single')

    render(
      <WorkProcessBlock
        reasoningDisplay="continuous"
        startedAtIso={new Date().toISOString()}
        streaming
        thinkingBlocks={[]}
        toolBlocks={toolBlocks}
        zh
      />,
    )

    expect(screen.getByTestId('assistant-tool-group-count').textContent).toBe('×3')
    fireEvent.click(screen.getByTestId('assistant-tool-group-toggle'))
    expect(screen.getByTestId('assistant-tool-detail').textContent).toContain('ok-3')
  })

  it('renders single waiting line while connecting and avoids duplicating it once WorkProcessBlock is active', () => {
    const connectingTurn: AgentSessionMessage = {
      id: 'assistant-connecting-1',
      entryId: null,
      role: 'assistant',
      createdAt: new Date(Date.now() - 5_000).toISOString(),
      blocks: [],
      stopReason: null,
      errorMessage: null,
      streaming: true,
    }
    const { container, rerender } = render(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant
        isRunning
        message={connectingTurn}
        onForkAtEntry={vi.fn()}
        onInspectCall={vi.fn()}
        onQuoteText={vi.fn()}
        onRetry={vi.fn()}
        onSideChatQuote={vi.fn()}
        retryPending={false}
        showLiveThinking
        zh
      />,
    )
    expect(screen.getByTestId('assistant-waiting-line')).toBeTruthy()
    expect(container.querySelectorAll('.cm-waiting-text')).toHaveLength(1)

    // During tool call (show_widget), WorkProcessBlock shows the step disclosure while
    // AssistantWaitingLine stays reachable with phase="visualizing", orbit dot pattern, and non-duplicate label
    const toolTurn: AgentSessionMessage = {
      ...connectingTurn,
      blocks: [
        { type: 'tool-call', callId: 'w1', name: 'show_widget', argumentsJson: '{}', status: 'running' },
      ],
    }
    rerender(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant
        isRunning
        message={toolTurn}
        onForkAtEntry={vi.fn()}
        onInspectCall={vi.fn()}
        onQuoteText={vi.fn()}
        onRetry={vi.fn()}
        onSideChatQuote={vi.fn()}
        retryPending={false}
        showLiveThinking
        zh
      />,
    )
    expect(screen.getByTestId('assistant-work-process')).toBeTruthy()
    const vizWaiting = screen.getByTestId('assistant-waiting-line')
    expect(vizWaiting.getAttribute('data-phase')).toBe('visualizing')
    expect(vizWaiting.querySelector('.cm-waiting-dots')?.getAttribute('data-pattern')).toBe('orbit')
    expect(vizWaiting.querySelector('.cm-waiting-text')?.textContent).toContain('交互可视化')
    // Must not duplicate WorkProcessBlock trigger header text verbatim
    const workHeader = screen.getByTestId('assistant-work-process-toggle').textContent ?? ''
    const waitingText = vizWaiting.querySelector('.cm-waiting-text')?.textContent ?? ''
    expect(workHeader).not.toContain(waitingText)

    // In [tool-call(done), widget(ready)] gap waiting for final prose, AssistantWaitingLine stays visible
    const postWidgetGapTurn: AgentSessionMessage = {
      ...connectingTurn,
      blocks: [
        { type: 'tool-call', callId: 'w1', name: 'show_widget', argumentsJson: '{}', status: 'done' },
        {
          type: 'widget',
          callId: 'w1',
          title: '血压趋势图',
          status: 'ready',
          revision: 1,
          runtimeVersion: 'cm-widget-rt-v1',
          sources: [],
        },
      ],
    }
    rerender(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant
        isRunning
        message={postWidgetGapTurn}
        onForkAtEntry={vi.fn()}
        onInspectCall={vi.fn()}
        onQuoteText={vi.fn()}
        onRetry={vi.fn()}
        onSideChatQuote={vi.fn()}
        retryPending={false}
        showLiveThinking
        zh
      />,
    )
    expect(screen.getByTestId('assistant-waiting-line').querySelector('.cm-waiting-text')?.textContent).toContain('整理最终临床结论')

    // Once trailing non-empty prose starts streaming, AssistantWaitingLine hides cleanly
    const streamingProseTurn: AgentSessionMessage = {
      ...postWidgetGapTurn,
      blocks: [
        ...postWidgetGapTurn.blocks,
        { type: 'text', text: '综合上述趋势，建议继续监测清晨血压。' },
      ],
    }
    rerender(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant
        isRunning
        message={streamingProseTurn}
        onForkAtEntry={vi.fn()}
        onInspectCall={vi.fn()}
        onQuoteText={vi.fn()}
        onRetry={vi.fn()}
        onSideChatQuote={vi.fn()}
        retryPending={false}
        showLiveThinking
        zh
      />,
    )
    expect(screen.queryByTestId('assistant-waiting-line')).toBeNull()

    // When showLiveThinking is false, thinkingText must not leak raw reasoning phrases into AssistantWaitingLine
    const hiddenThinkingTurn: AgentSessionMessage = {
      ...connectingTurn,
      blocks: [
        { type: 'thinking', thinking: '隐秘内部推理：排除主动脉夹层' },
      ],
    }
    rerender(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant
        isRunning
        message={hiddenThinkingTurn}
        onForkAtEntry={vi.fn()}
        onInspectCall={vi.fn()}
        onQuoteText={vi.fn()}
        onRetry={vi.fn()}
        onSideChatQuote={vi.fn()}
        retryPending={false}
        showLiveThinking={false}
        zh
      />,
    )
    const hiddenWait = screen.getByTestId('assistant-waiting-line')
    expect(hiddenWait.getAttribute('data-phase')).toBe('thinking')
    expect(hiddenWait.querySelector('.cm-waiting-text')?.textContent).toBe('正在思考分析…')
    expect(hiddenWait.textContent).not.toContain('主动脉夹层')
  })

  it('extracts live thinking phrases, renders single-layer compositor shimmer with Grid Sizer, 3 dot patterns, and sleep protection (#640)', () => {
    expect(extractLiveThinkingPhrase('## 分析思路\n- 先核查血钾和肌酐。再评估利尿剂剂量')).toBe('再评估利尿剂剂量')
    expect(extractLiveThinkingPhrase('   \n---\n  ')).toBeNull()

    const twentySecondsAgo = new Date(Date.now() - 20_000).toISOString()
    const { container, rerender } = render(
      <AssistantWaitingLine
        phase="thinking"
        startedAtIso={twentySecondsAgo}
        thinkingText={'第一步：排查肺栓塞风险\n第二步：核对 D-二聚体与肌钙蛋白趋势'}
        zh
      />,
    )

    // Single text layer — zero duplicate overlaid text copies that can ghost on CJK/HiDPI
    expect(container.querySelectorAll('.cm-waiting-text')).toHaveLength(1)
    expect(container.querySelector('.cm-swap-sizer')).toBeTruthy()
    expect(container.querySelector('.cm-waiting-dots')?.getAttribute('data-pattern')).toBe('wave')
    expect(container.querySelector('.cm-waiting-text')?.textContent).toContain('核对 D-二聚体')
    expect(screen.getByTestId('assistant-waiting-overtime').textContent).toContain('响应较慢')

    // Approval phase activates the 3rd dot pattern ('pulse')
    rerender(
      <AssistantWaitingLine
        phase="approval"
        startedAtIso={twentySecondsAgo}
        zh
      />,
    )
    expect(container.querySelector('.cm-waiting-dots')?.getAttribute('data-pattern')).toBe('pulse')

    // CSS contract: compositor-only shimmer (no background-position animation), sleep guard on .cm-waiting-dot,
    // and packages/ui styles.css has no unlayered universal letter-spacing reset blocking Tailwind tracking-*
    const panelCss = readFileSync(resolve(import.meta.dirname, 'assistant-panel.css'), 'utf8')
    expect(panelCss).not.toContain('background-position:')
    expect(panelCss).toContain(':root:not([data-motion="reduced"]):not([data-cm-asleep="true"]) .cm-waiting-dot')
    expect(panelCss).toContain('.cm-waiting-dots[data-pattern="pulse"]')
    expect(panelCss).toContain('filter: blur(')

    const uiStylesCss = readFileSync(resolve(import.meta.dirname, '../../../../../packages/ui/src/styles.css'), 'utf8')
    expect(uiStylesCss).not.toMatch(/\[data-clinmesh-app="web"\]\s*\*\s*,?\s*\{[^}]*letter-spacing/s)
    expect(uiStylesCss).toMatch(/@layer base\s*\{[\s\S]*\[data-clinmesh-app="web"\] :lang\(zh\)\s*\{\s*letter-spacing:\s*0;/)
  })

  it('supports edge tick-rail hover expansion and Alt+ArrowUp/ArrowDown keyboard turn navigation', () => {
    const onJump = vi.fn()
    render(
      <AssistantTurnNav
        activeTurnId="u2"
        onJumpToTurn={onJump}
        turns={[
          { id: 'u1', index: 1, preview: '首诊主诉与体征' },
          { id: 'u2', index: 2, preview: '检验趋势分析' },
          { id: 'u3', index: 3, preview: '用药安全核对' },
        ]}
        zh
      />,
    )

    fireEvent.keyDown(window, { key: 'ArrowUp', altKey: true })
    expect(onJump).toHaveBeenCalledWith('u1')

    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true })
    expect(onJump).toHaveBeenCalledWith('u3')

    const navRoot = screen.getByTestId('assistant-turn-nav')
    fireEvent.mouseEnter(navRoot)
    const popover = screen.getByTestId('assistant-turn-nav-popover')
    expect(popover.textContent).toContain('检验趋势分析')
    fireEvent.click(screen.getByTestId('assistant-turn-nav-item-3'))
    expect(onJump).toHaveBeenCalledWith('u3')
  })

  it('enforces scroll-owner priority arbitration and frame-drop circuit breaker', () => {
    expect(canClaimScrollOwner('reader', 'follow')).toBe(false)
    expect(canClaimScrollOwner('follow', 'reader')).toBe(true)
    expect(canClaimScrollOwner('reader', 'jump')).toBe(true)
    expect(canClaimScrollOwner('jump', 'reader')).toBe(false)

    let slowCount = 0
    for (let i = 0; i < 3; i += 1) {
      const step = shouldTripRevealCircuit(slowCount, 64)
      expect(step.tripped).toBe(false)
      slowCount = step.nextCount
    }
    const fourth = shouldTripRevealCircuit(slowCount, 64)
    expect(fourth.tripped).toBe(true)
    // Wake spike >= 1000ms must not trip circuit
    expect(shouldTripRevealCircuit(3, 1_500)).toEqual({ nextCount: 0, tripped: false })
  })

  it('groups chat sessions by date bucket and indents forked child threads beneath parents', () => {
    const nowMs = Date.parse('2026-11-30T12:00:00.000Z')
    const makeSummary = (id: string, updatedAt: string, forkedFromSessionId: string | null = null): AgentSessionSummary => ({
      sessionId: id,
      conversationId: Number(id.replace(/\D/g, '') || '1'),
      kind: 'clinician-assistant',
      title: `会话 ${id}`,
      scope: {
        workspaceId: 'ws-1',
        epoch: 'e-1',
        roleCode: 'clinician',
        encounterId: null,
        caseId: null,
        patientId: null,
      },
      forkedFromSessionId,
      status: 'idle',
      lastError: null,
      messageCount: 4,
      createdAt: updatedAt,
      updatedAt,
    })

    const sections = buildGroupedSessionSections(
      [
        { session: makeSummary('s1', '2026-11-30T10:00:00.000Z'), snippet: null },
        { session: makeSummary('s2', '2026-11-30T11:00:00.000Z', 's1'), snippet: null },
        { session: makeSummary('s3', '2026-11-29T10:00:00.000Z'), snippet: null },
        { session: makeSummary('s4', '2026-11-10T10:00:00.000Z'), snippet: null },
      ],
      nowMs,
    )

    expect(sections.map(s => s.key)).toEqual(['today', 'yesterday', 'older'])
    expect(sections[0]?.items.map(i => ({ id: i.session.sessionId, depth: i.depth }))).toEqual([
      { id: 's1', depth: 0 },
      { id: 's2', depth: 1 },
    ])
  })

  it('scopes 4 care-setting tabs by user role, defaults to all, hides general row badges, and surfaces running indicators on both rows and tabs (#640)', () => {
    expect(deriveAgentSessionCareSetting({ encounterId: null, roleCode: 'outpatient-doctor' })).toBe('general')
    expect(deriveAgentSessionCareSetting({ encounterId: 'enc-101', roleCode: 'outpatient-doctor' })).toBe('outpatient')
    expect(deriveAgentSessionCareSetting({ encounterId: 'adm-202', roleCode: 'inpatient-doctor' })).toBe('inpatient')

    expect(resolveAccessibleDoctorSessionRoles('outpatient-doctor', ['outpatient-doctor', 'inpatient-doctor']))
      .toEqual(['outpatient-doctor', 'inpatient-doctor'])
    expect(resolveAccessibleDoctorSessionRoles('outpatient-doctor', ['outpatient-doctor']))
      .toEqual(['outpatient-doctor'])
    expect(resolveAccessibleDoctorSessionRoles('pharmacist', ['pharmacist', 'inpatient-doctor']))
      .toEqual(['pharmacist'])

    expect(resolveVisibleChatTabs({
      actorRoleCode: 'outpatient-doctor',
      availableRoleCodes: ['outpatient-doctor'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
    })).toEqual(['all', 'general', 'outpatient'])
    expect(resolveVisibleChatTabs({
      actorRoleCode: 'inpatient-doctor',
      availableRoleCodes: ['inpatient-doctor'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
    })).toEqual(['all', 'general', 'inpatient'])
    expect(resolveVisibleChatTabs({
      actorRoleCode: 'outpatient-doctor',
      availableRoleCodes: ['outpatient-doctor', 'inpatient-doctor'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
    })).toEqual(['all', 'general', 'outpatient', 'inpatient'])
    expect(resolveVisibleChatTabs({
      actorRoleCode: 'administrator',
      availableRoleCodes: ['administrator'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
    })).toEqual(['all'])

    const makeSession = (
      id: string,
      title: string,
      opts: { roleCode: string; encounterId: string | null; patientName?: string | null; status?: 'idle' | 'running' },
    ): AgentSessionSummary => ({
      sessionId: id,
      conversationId: Number(id.replace(/\D/g, '') || '1'),
      kind: 'clinician-assistant',
      title,
      scope: {
        workspaceId: 'ws-1',
        epoch: 'e-1',
        roleCode: opts.roleCode,
        encounterId: opts.encounterId,
        caseId: opts.encounterId,
        patientId: opts.encounterId ? `pat-${id}` : null,
      },
      patientName: opts.patientName ?? null,
      forkedFromSessionId: null,
      status: opts.status ?? 'idle',
      lastError: null,
      messageCount: 12,
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:00:00.000Z',
    })

    render(
      <ChatSessionList
        deletePending={false}
        filter="all"
        onCreateNew={vi.fn()}
        onDeleteSession={vi.fn()}
        onExportSession={vi.fn()}
        onFilterChange={vi.fn()}
        onRenameSession={vi.fn()}
        onSearchTextChange={vi.fn()}
        onSelectSession={vi.fn()}
        ongoingIndicator="breathe"
        renamePending={false}
        rows={[
          { session: makeSession('s1', '帮我理解平台架构', { roleCode: 'outpatient-doctor', encounterId: null, status: 'running' }), snippet: null },
          { session: makeSession('s2', '胸痛鉴别讨论', { roleCode: 'outpatient-doctor', encounterId: 'enc-1', patientName: '张琴' }), snippet: null },
          { session: makeSession('s3', '出院带药核对', { roleCode: 'inpatient-doctor', encounterId: 'adm-2', patientName: '李明' }), snippet: null },
        ]}
        searchText=""
        selectedSessionId="s1"
        tabStats={{
          all: { count: 3, runningCount: 2 },
          general: { count: 1, runningCount: 1 },
          outpatient: { count: 1, runningCount: 1 },
          inpatient: { count: 1, runningCount: 0 },
        }}
        visibleTabs={['all', 'general', 'outpatient', 'inpatient']}
        zh
      />,
    )

    // Rows must not render redundant "通用" badge or round count subline
    const renderedRows = screen.getAllByTestId('chat-session-row')
    for (const row of renderedRows) {
      expect(row.textContent).not.toContain('通用')
      expect(row.textContent).not.toContain('12 轮')
    }
    const careMeta = screen.getAllByTestId('chat-session-care-meta').map(el => el.textContent)
    expect(careMeta).toEqual(['门诊 · 张琴', '住院 · 李明'])

    // Running visual cues present on both the running row and tabs with running sessions (including All)
    expect(screen.getByTestId('chat-care-tab-all').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('chat-session-running-dot')).toBeTruthy()
    expect(screen.getByTestId('chat-session-running-pill').textContent).toBe('生成中')
    expect(screen.getByTestId('chat-care-tab-running-all')).toBeTruthy()
    expect(screen.getByTestId('chat-care-tab-running-general')).toBeTruthy()
    expect(screen.getByTestId('chat-care-tab-running-outpatient')).toBeTruthy()
    expect(screen.queryByTestId('chat-care-tab-running-inpatient')).toBeNull()
  })

  it('collects and deduplicates session built-in artifacts and Open Artifact canvases newest-first', () => {
    const messages: AgentSessionMessage[] = [
      {
        id: 'a1',
        entryId: 1,
        role: 'assistant',
        createdAt: '2026-11-30T10:00:00.000Z',
        blocks: [
          {
            type: 'artifact',
            callId: 'c1',
            artifactId: 'art-1',
            versionId: 'v1',
            revision: 1,
            artifactType: 'html',
            title: '检验趋势图',
            status: 'ready',
          },
          {
            type: 'open-artifact',
            callId: 'c2',
            artifactId: 'oa-1',
            url: 'http://localhost:4100/a/oa-1',
            viewUrl: 'http://localhost:4100/v/oa-1',
            artifactType: 'canvas',
            title: '科会汇报稿',
            status: 'ready',
          },
        ],
        stopReason: 'stop',
        errorMessage: null,
        streaming: false,
      },
      {
        id: 'a2',
        entryId: 2,
        role: 'assistant',
        createdAt: '2026-11-30T10:05:00.000Z',
        blocks: [
          {
            type: 'artifact',
            callId: 'c3',
            artifactId: 'art-1',
            versionId: 'v2',
            revision: 2,
            artifactType: 'html',
            title: '检验趋势图（更新）',
            status: 'ready',
          },
        ],
        stopReason: 'stop',
        errorMessage: null,
        streaming: false,
      },
    ]

    const collected = collectSessionArtifacts(messages)
    expect(collected).toHaveLength(2)
    expect(collected[0]).toMatchObject({ kind: 'builtin', artifactId: 'art-1', versionId: 'v2', revision: 2 })
    expect(collected[1]).toMatchObject({ kind: 'open-artifact', artifactId: 'oa-1', title: '科会汇报稿' })
  })

  it('overwrites shortened retry/approval snapshots and syncs compact/reset query cache in ChatSpace while defaulting to All tab (#640)', async () => {
    const baseSession: AgentSessionSummary = {
      sessionId: 'asess-retry-1',
      conversationId: 101,
      kind: 'clinician-assistant',
      title: '门诊检验复核',
      scope: {
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
        encounterId: 'enc-1',
        caseId: 'case-1',
        patientId: 'pat-1',
      },
      patientName: '张琴',
      careSetting: 'outpatient',
      forkedFromSessionId: null,
      status: 'idle',
      lastError: null,
      messageCount: 3,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:05:00.000Z',
    }

    const longDetail: AgentSessionDetail = {
      session: baseSession,
      messages: [
        {
          id: 'u-1',
          entryId: 1,
          role: 'user',
          createdAt: '2026-12-01T09:00:00.000Z',
          blocks: [{ type: 'text', text: '请复核血常规并开立检验申请' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
        },
        {
          id: 'a-1',
          entryId: 2,
          role: 'assistant',
          createdAt: '2026-12-01T09:01:00.000Z',
          blocks: [
            { type: 'tool-call', callId: 'tc-1', name: 'his_doctor_case_get', argumentsJson: '{}', status: 'done', output: '{"ok":true}' },
            { type: 'text', text: '这是一段包含多步工具调用与长文本输出的旧回复内容。' },
          ],
          stopReason: 'stop',
          errorMessage: null,
          streaming: false,
        },
      ],
      canRetryLatest: true,
      latestContextCall: null,
      queuedInputs: [],
      retryState: null,
      compactionState: { active: false },
      pendingApprovals: [
        {
          approvalId: 'appr-1',
          taskId: 11,
          callId: 'call-appr-1',
          operationId: 'encounter.laboratory-request.issue',
          toolName: 'his_encounter_laboratory_request_issue',
          title: '开立血常规检验',
          summary: '确认开立血常规检验申请',
          risk: 'high-risk-write',
          argumentsPreview: '{}',
          createdAt: '2026-12-01T09:01:00.000Z',
          expiresAt: '2026-12-01T09:31:00.000Z',
        },
      ],
      pendingUiRequests: [],
      pendingOpenArtifactWakes: [],
      devReflections: [],
      mutationVersion: 0,
    }

    // Shorter snapshot returned by retry (assistant tool turn omitted and replaced by fresh running placeholder)
    const retriedDetail: AgentSessionDetail = {
      ...longDetail,
      session: { ...baseSession, status: 'running', messageCount: 1, updatedAt: '2026-12-01T09:06:00.000Z' },
      messages: [longDetail.messages[0]!],
      canRetryLatest: false,
      pendingApprovals: [],
    }

    // Snapshot returned by approval resolution (pendingApprovals cleared, status idle, fewer blocks)
    const approvedDetail: AgentSessionDetail = {
      ...longDetail,
      session: { ...baseSession, status: 'idle', updatedAt: '2026-12-01T09:05:30.000Z' },
      messages: [
        longDetail.messages[0]!,
        {
          id: 'a-1',
          entryId: 2,
          role: 'assistant',
          createdAt: '2026-12-01T09:01:00.000Z',
          blocks: [{ type: 'text', text: '已确认' }],
          stopReason: 'stop',
          errorMessage: null,
          streaming: false,
        },
      ],
      pendingApprovals: [],
      mutationVersion: 1,
    }

    const compactedDetail: AgentSessionDetail = {
      ...approvedDetail,
      session: { ...baseSession, updatedAt: '2026-12-01T09:07:00.000Z' },
      messages: [
        {
          id: 'sys-compact-1',
          entryId: 3,
          role: 'system',
          createdAt: '2026-12-01T09:07:00.000Z',
          blocks: [{ type: 'text', text: '上下文压缩摘要' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
          isCompactionSummary: true,
        },
      ],
    }

    const resetDetail: AgentSessionDetail = {
      ...compactedDetail,
      session: { ...baseSession, updatedAt: '2026-12-01T09:08:00.000Z' },
      messages: [
        {
          id: 'sys-reset-1',
          entryId: 4,
          role: 'system',
          createdAt: '2026-12-01T09:08:00.000Z',
          blocks: [{ type: 'text', text: '上下文已重置' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
          isResetBoundary: true,
        },
      ],
    }

    let currentDetail = longDetail
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(rawUrl, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return new Response(JSON.stringify({ sessions: [currentDetail.session] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-retry-1' && method === 'GET') {
        return new Response(JSON.stringify(currentDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-retry-1/approvals/appr-1' && method === 'POST') {
        currentDetail = approvedDetail
        return new Response(JSON.stringify(approvedDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-retry-1/retry' && method === 'POST') {
        currentDetail = retriedDetail
        return new Response(JSON.stringify(retriedDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-retry-1/stop' && method === 'POST') {
        currentDetail = approvedDetail
        return new Response(JSON.stringify(approvedDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-retry-1/compact' && method === 'POST') {
        currentDetail = compactedDetail
        return new Response(JSON.stringify(compactedDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-retry-1/reset' && method === 'POST') {
        currentDetail = resetDetail
        return new Response(JSON.stringify(resetDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return new Response(JSON.stringify({
          fetchedAt: '2026-12-01T09:00:00.000Z',
          providers: [],
          localProviders: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-retry-1/clinical-entities') {
        return new Response(JSON.stringify({ encounterId: 'enc-1', caseId: 'case-1', entities: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    })

    const sessionCtx: SessionContext = {
      actor: {
        actorId: 'actor-doc-1',
        roleCode: 'outpatient-doctor',
        practitionerId: 'prac-1',
        practitionerRoleId: 'pr-1',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        scenarioRunId: 'run-1',
      },
      availableRoles: [
        { id: 'pr-1', code: 'outpatient-doctor', locationId: 'loc-1', organizationId: 'org-1', practitionerId: 'prac-1', practitionerName: '王医生' },
        { id: 'pr-2', code: 'inpatient-doctor', locationId: 'loc-2', organizationId: 'org-1', practitionerId: 'prac-1', practitionerName: '王医生' },
      ],
      user: { id: 'user-doc-1', email: 'doctor@demo.clinmesh.local', name: '王医生' },
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <ChatSpace locale="zh-CN" onNavigate={vi.fn()} session={sessionCtx} />
      </QueryClientProvider>,
    )

    try {
      // 1. Default tab is 'all' so an outpatient-only session is immediately visible & auto-selected (no empty general screen)
      await waitFor(() => {
        expect(screen.getByTestId('chat-care-tab-all').getAttribute('aria-pressed')).toBe('true')
        expect(screen.getByTestId('assistant-approval-card')).toBeTruthy()
      })

      // 2. Resolving approval directly replaces cache even when new snapshot has shorter blocks
      fireEvent.click(screen.getByTestId('assistant-approval-approve'))
      await waitFor(() => {
        expect(screen.queryByTestId('assistant-approval-card')).toBeNull()
        const cached = queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-retry-1'))
        expect(cached?.pendingApprovals).toHaveLength(0)
        expect(cached?.messages[1]?.blocks[0]).toMatchObject({ type: 'text', text: '已确认' })
      })

      // 3. Retry directly overwrites cache even when retried snapshot has fewer messages
      fireEvent.click(screen.getByRole('button', { name: '重试最新问题' }))
      await waitFor(() => {
        const cached = queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-retry-1'))
        expect(cached?.messages).toHaveLength(1)
        expect(cached?.session.status).toBe('running')
      })

      // 4. Restore idle detail and verify /compact and /reset update agentQueryKeys.sessionDetail(id) cache
      // Trigger /compact and /reset via the composer slash commands after session is idle again
      currentDetail = approvedDetail
      fireEvent.click(screen.getByRole('button', { name: '停止生成' }))
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: '停止生成' })).toBeNull()
      })
      const composer = screen.getByLabelText('向临床助手提问')
      fireEvent.change(composer, { target: { value: '/compact' } })
      fireEvent.click(screen.getByRole('button', { name: '发送临床助手消息' }))
      await waitFor(() => {
        const cached = queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-retry-1'))
        expect(cached?.messages.some(m => m.isCompactionSummary === true)).toBe(true)
      })

      fireEvent.change(composer, { target: { value: '/reset' } })
      fireEvent.click(screen.getByRole('button', { name: '发送临床助手消息' }))
      await waitFor(() => {
        const cached = queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-retry-1'))
        expect(cached?.messages.some(m => m.isResetBoundary === true)).toBe(true)
      })

      // 5. Search input + care-setting tab highlight stay strictly in sync
      const searchInput = screen.getByLabelText('全文搜索历史会话')
      fireEvent.change(searchInput, { target: { value: '门诊检验' } })
      expect(screen.getAllByTestId('chat-session-row')).toHaveLength(1)
      fireEvent.click(screen.getByTestId('chat-care-tab-general'))
      await waitFor(() => {
        expect(screen.getByTestId('chat-care-tab-general').getAttribute('aria-pressed')).toBe('true')
        expect(screen.queryAllByTestId('chat-session-row')).toHaveLength(0)
      })
      fireEvent.click(screen.getByTestId('chat-care-tab-outpatient'))
      await waitFor(() => {
        expect(screen.getByTestId('chat-care-tab-outpatient').getAttribute('aria-pressed')).toBe('true')
        expect(screen.getAllByTestId('chat-session-row')).toHaveLength(1)
      })
    } finally {
      unmount()
      await act(async () => {
        queryClient.clear()
      })
      fetchSpy.mockRestore()
    }
  })

  it('keeps ThinkingTeleprompter auto-scrolling to bottom during rapid token deltas and pauses on user upward wheel', () => {
    vi.useFakeTimers()
    const startedAtIso = new Date().toISOString()

    const { rerender } = render(
      <WorkProcessBlock
        defaultOpenWhenStreaming
        reasoningDisplay="continuous"
        startedAtIso={startedAtIso}
        streaming
        thinkingBlocks={[{ type: 'thinking', thinking: '第 1 步思考' }]}
        toolBlocks={[]}
        zh
      />,
    )

    const teleprompter = screen.getByTestId('assistant-thinking-teleprompter')
    let currentScrollTop = 0
    let currentScrollHeight = 420
    Object.defineProperty(teleprompter, 'clientHeight', { configurable: true, get: () => 120 })
    Object.defineProperty(teleprompter, 'scrollHeight', { configurable: true, get: () => currentScrollHeight })
    Object.defineProperty(teleprompter, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => { currentScrollTop = value },
    })
    const scrollToSpy = vi.fn((options?: ScrollToOptions) => {
      if (typeof options?.top === 'number') {
        // Simulate intermediate smooth-scroll frame followed by arrival at bottom
        currentScrollTop = Math.floor(options.top / 2)
        fireEvent.scroll(teleprompter)
        currentScrollTop = options.top
      }
    })
    Object.defineProperty(teleprompter, 'scrollTo', { configurable: true, value: scrollToSpy })

    // Append deltas every 200ms (faster than 840ms interval) -> interval must NOT be reset to 0
    for (let i = 2; i <= 6; i += 1) {
      act(() => {
        vi.advanceTimersByTime(200)
      })
      currentScrollHeight += 40
      rerender(
        <WorkProcessBlock
          defaultOpenWhenStreaming
          reasoningDisplay="continuous"
          startedAtIso={startedAtIso}
          streaming
          thinkingBlocks={[{ type: 'thinking', thinking: `第 ${i} 步思考`.repeat(i) }]}
          toolBlocks={[]}
          zh
        />,
      )
    }

    expect(scrollToSpy).toHaveBeenCalledTimes(1)
    expect(currentScrollTop).toBeGreaterThan(200)

    // Subsequent tick keeps advancing after smooth-scroll intermediate events did not falsely pause
    currentScrollHeight += 200
    act(() => {
      vi.advanceTimersByTime(840)
    })
    expect(scrollToSpy).toHaveBeenCalledTimes(2)
    expect(currentScrollTop).toBe(currentScrollHeight - 120)

    // User upward wheel scroll pauses further automatic scrolling
    currentScrollTop = 40
    fireEvent.wheel(teleprompter, { deltaY: -60 })
    currentScrollHeight += 180
    act(() => {
      vi.advanceTimersByTime(840)
    })
    expect(scrollToSpy).toHaveBeenCalledTimes(2)
  })

  it('syncs AssistantPreferencesMenu reasoning display with showLiveThinking and updates streaming WorkProcessBlock live', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    // Start in collapsed / showLiveThinking=false state (reproducing the stuck switch bug)
    setReasoningDisplayPreference('collapsed')
    expect(readAssistantUxPreferences().reasoningDisplay).toBe('collapsed')
    expect(readLlmSettings().showLiveThinking).toBe(false)

    function LiveThinkingSyncHarness() {
      const ux = useAssistantUxPreferences()
      const llm = useLlmSettings()
      return (
        <div>
          <AssistantPreferencesMenu
            autoCompact
            customInstructions={null}
            onSaveSessionSettings={vi.fn()}
            openOverride
            savePending={false}
            sessionId="asess-pref-sync"
            zh
          />
          <WorkProcessBlock
            defaultOpenWhenStreaming={llm.showLiveThinking}
            reasoningDisplay={ux.reasoningDisplay}
            startedAtIso={new Date().toISOString()}
            streaming
            thinkingBlocks={[{ type: 'thinking', thinking: '第一行思路\n第二行思路' }]}
            toolBlocks={[
              {
                type: 'tool-call',
                callId: 'call-sync-1',
                name: 'macro_clinical_briefing',
                argumentsJson: '{}',
                status: 'running',
              },
            ]}
            zh
          />
        </div>
      )
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <LiveThinkingSyncHarness />
      </QueryClientProvider>,
    )

    try {
      const toggle = screen.getByTestId('assistant-work-process-toggle')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryByTestId('assistant-thinking-stepped-window')).toBeNull()

      // Switch from "折叠" -> "展开" in preferences menu: both switches sync and streaming block expands immediately
      fireEvent.click(screen.getByRole('button', { name: '展开' }))
      expect(readAssistantUxPreferences().reasoningDisplay).toBe('continuous')
      expect(readLlmSettings().showLiveThinking).toBe(true)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(screen.getByTestId('assistant-thinking-teleprompter')).toBeTruthy()

      // Switch to "两行步进": collapses full panel into stepped preview while keeping showLiveThinking=true
      fireEvent.click(screen.getByRole('button', { name: '两行步进' }))
      expect(readAssistantUxPreferences().reasoningDisplay).toBe('stepped')
      expect(readLlmSettings().showLiveThinking).toBe(true)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(screen.getByTestId('assistant-thinking-stepped-window')).toBeTruthy()

      // Switch back to "折叠": disables showLiveThinking and hides stepped window
      fireEvent.click(screen.getByRole('button', { name: '折叠' }))
      expect(readAssistantUxPreferences().reasoningDisplay).toBe('collapsed')
      expect(readLlmSettings().showLiveThinking).toBe(false)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryByTestId('assistant-thinking-stepped-window')).toBeNull()

      // Toggling showLiveThinking back on via settings helper restores stepped mode
      act(() => {
        setShowLiveThinkingPreference(true)
      })
      expect(readLlmSettings().showLiveThinking).toBe(true)
      expect(readAssistantUxPreferences().reasoningDisplay).toBe('stepped')
    } finally {
      unmount()
      queryClient.clear()
      fetchSpy.mockRestore()
    }
  })
})
