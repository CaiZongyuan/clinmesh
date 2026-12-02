// @vitest-environment jsdom
import {
  deriveAgentSessionCareSetting,
  resolveAccessibleDoctorSessionRoles,
  type AgentContentBlock,
  type AgentSessionMessage,
  type AgentSessionSummary,
  type ModelCallSummary,
} from '@clinmesh/contracts/agent-sessions'
import { toAgentHisToolName } from '@clinmesh/contracts/agent-capabilities'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildGroupedSessionSections,
  ChatSessionList,
  resolveVisibleChatTabs,
} from '../../shell/spaces/chat-session-list.tsx'
import { collectSessionArtifacts } from '../../shell/spaces/chat-space.tsx'
import { AgentContentRenderer } from './agent-content-renderer.tsx'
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
  resetAssistantUxPreferences,
  updateAssistantUxPreferences,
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
  resetAssistantUxPreferences()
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

    // Once a tool call (e.g. show_widget) or thinking block starts, WorkProcessBlock owns status without duplicating AssistantWaitingLine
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
    expect(screen.queryByTestId('assistant-waiting-line')).toBeNull()
  })

  it('extracts live thinking phrases and renders single-layer shimmer waiting line with overtime cue', () => {
    expect(extractLiveThinkingPhrase('## 分析思路\n- 先核查血钾和肌酐。再评估利尿剂剂量')).toBe('再评估利尿剂剂量')
    expect(extractLiveThinkingPhrase('   \n---\n  ')).toBeNull()

    const twentySecondsAgo = new Date(Date.now() - 20_000).toISOString()
    const { container } = render(
      <AssistantWaitingLine
        phase="thinking"
        startedAtIso={twentySecondsAgo}
        thinkingText={'第一步：排查肺栓塞风险\n第二步：核对 D-二聚体与肌钙蛋白趋势'}
        zh
      />,
    )

    // Single text layer — zero duplicate overlaid text copies that can ghost on CJK/HiDPI
    expect(container.querySelectorAll('.cm-waiting-text')).toHaveLength(1)
    expect(container.querySelector('.cm-waiting-text')?.textContent).toContain('核对 D-二聚体')
    expect(screen.getByTestId('assistant-waiting-overtime').textContent).toContain('响应较慢')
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

  it('scopes care-setting tabs by user role, defaults to general, hides general row badges, and surfaces running indicators on both rows and tabs', () => {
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
    })).toEqual(['general', 'outpatient'])
    expect(resolveVisibleChatTabs({
      actorRoleCode: 'inpatient-doctor',
      availableRoleCodes: ['inpatient-doctor'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
    })).toEqual(['general', 'inpatient'])
    expect(resolveVisibleChatTabs({
      actorRoleCode: 'outpatient-doctor',
      availableRoleCodes: ['outpatient-doctor', 'inpatient-doctor'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
    })).toEqual(['general', 'outpatient', 'inpatient'])
    expect(resolveVisibleChatTabs({
      actorRoleCode: 'administrator',
      availableRoleCodes: ['administrator'],
      hasOutpatientSessions: false,
      hasInpatientSessions: false,
    })).toEqual(['general'])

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
        filter="general"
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
          general: { count: 1, runningCount: 1 },
          outpatient: { count: 1, runningCount: 1 },
          inpatient: { count: 1, runningCount: 0 },
        }}
        visibleTabs={['general', 'outpatient', 'inpatient']}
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

    // Running visual cues present on both the running row and tabs with running sessions
    expect(screen.getByTestId('chat-session-running-dot')).toBeTruthy()
    expect(screen.getByTestId('chat-session-running-pill').textContent).toBe('生成中')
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
})
