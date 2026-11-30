// @vitest-environment jsdom
import type { AgentContentBlock, ModelCallSummary } from '@clinmesh/contracts/agent-sessions'
import { toAgentHisToolName } from '@clinmesh/contracts/agent-capabilities'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentContentRenderer } from './agent-content-renderer.tsx'
import { shouldPlaySoundCue } from './assistant-sound-cues.ts'
import {
  AssistantTurnNav,
  PendingUiBridgeBanner,
} from './assistant-turn-components.tsx'
import {
  resetAssistantUxPreferences,
  updateAssistantUxPreferences,
  readAssistantUxPreferences,
} from './assistant-ux-storage.ts'
import { ContextCompositionBar } from './context-composition-bar.tsx'
import { ContextOccupancyRing } from './context-occupancy-ring.tsx'
import {
  formatToolArgumentsForDetail,
  formatToolDisplayName,
  summarizeToolArguments,
} from './tool-display-labels.ts'
import { WorkProcessBlock } from './work-process-block.tsx'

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
})
