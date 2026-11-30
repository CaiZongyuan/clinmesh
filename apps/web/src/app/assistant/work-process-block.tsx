import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@clinmesh/ui/components/collapsible'
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronRightIcon,
  LoaderCircleIcon,
  SparklesIcon,
  WrenchIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AssistantReasoningDisplay } from './assistant-ux-storage.ts'
import {
  formatToolArgumentsForDetail,
  formatToolDisplayName,
  summarizeToolArguments,
} from './tool-display-labels.ts'

type ThinkingBlock = Extract<AgentContentBlock, { type: 'thinking' }>
type ToolCallBlock = Extract<AgentContentBlock, { type: 'tool-call' }>

/**
 * Module-level expansion registry keyed by tool callId so rows opened during
 * streaming stay expanded across live-* -> entry-* remounts (inspired by pi-web).
 */
const expandedToolCallIds = new Set<string>()

function formatDurationBadge(durationMs: number | null | undefined, zh: boolean): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return ''
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  const sec = (durationMs / 1000).toFixed(1)
  return zh ? `${sec} 秒` : `${sec}s`
}

/**
 * Leaf clock component: isolates the 1s tick interval so ticking never re-renders
 * the entire WorkProcessBlock or message turn.
 */
function LiveElapsedLabel({
  running,
  startedAtIso,
  durationMs,
  zh,
}: {
  running: boolean
  startedAtIso: string
  durationMs?: number | null | undefined
  zh: boolean
}): React.JSX.Element | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running || typeof window === 'undefined') return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])

  if (running) {
    const startedMs = Date.parse(startedAtIso)
    const elapsedSec = Number.isFinite(startedMs) ? Math.max(0, Math.floor((now - startedMs) / 1000)) : 0
    return (
      <span className="cm-rolling-num text-[0.6875rem] text-muted-foreground tabular-nums">
        {zh ? `${elapsedSec} 秒` : `${elapsedSec}s`}
      </span>
    )
  }

  const label = formatDurationBadge(durationMs, zh)
  if (label.length === 0) return null
  return (
    <span className="cm-rolling-num text-[0.6875rem] text-muted-foreground tabular-nums">
      {label}
    </span>
  )
}

function extractSteppedPreviewLines(blocks: readonly ThinkingBlock[], zh: boolean): readonly string[] {
  const combined = blocks
    .map(b => (b.redacted && b.thinking.length === 0
      ? (zh ? '模型内部推理（已隐藏）' : 'Internal reasoning (redacted)')
      : b.thinking))
    .join('\n')
  const rawLines = combined
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  if (rawLines.length === 0) return []
  const tail = rawLines.slice(-2)
  return tail.map(line => (line.length > 96 ? `${line.slice(0, 95)}…` : line))
}

function ToolRow({
  block,
  zh,
}: {
  block: ToolCallBlock
  zh: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(() => expandedToolCallIds.has(block.callId))
  const statusLabel = block.status === 'done'
    ? (zh ? '已完成' : 'Done')
    : block.status === 'error'
      ? (zh ? '失败' : 'Error')
      : block.status === 'running'
        ? (zh ? '执行中' : 'Running')
        : (zh ? '等待中' : 'Pending')

  const friendlyName = formatToolDisplayName(block.name, zh)
  const argSummary = useMemo(
    () => summarizeToolArguments(block.name, block.argumentsJson, zh),
    [block.argumentsJson, block.name, zh],
  )
  const detailArgs = useMemo(
    () => (open ? formatToolArgumentsForDetail(block.name, block.argumentsJson, zh) : ''),
    [block.argumentsJson, block.name, open, zh],
  )

  return (
    <Collapsible
      className="rounded-md"
      onOpenChange={(next) => {
        setOpen(next)
        if (next) expandedToolCallIds.add(block.callId)
        else expandedToolCallIds.delete(block.callId)
      }}
      open={open}
    >
      <CollapsibleTrigger
        aria-label={`${friendlyName} (${block.name})`}
        className="group/tool-trigger cm-work-tool-trigger"
        data-testid="assistant-tool-toggle"
      >
        <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
          {block.status === 'running' || block.status === 'pending' ? (
            <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
          ) : block.status === 'error' ? (
            <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
          )}
          <span className="truncate font-medium">{friendlyName}</span>
          {argSummary ? (
            <span className="hidden truncate text-[0.6875rem] text-muted-foreground sm:inline">
              · {argSummary}
            </span>
          ) : null}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <Badge
            className="px-1.5 py-0 text-[0.6875rem]"
            variant={block.status === 'error' ? 'destructive' : 'secondary'}
          >
            {statusLabel}
          </Badge>
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded/tool-trigger:rotate-90"
          />
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="cm-work-tool-detail" data-testid="assistant-tool-detail">
          <div className="flex items-center gap-1.5 font-mono text-[0.6875rem] text-muted-foreground">
            <WrenchIcon aria-hidden="true" className="size-3 shrink-0" />
            <span>{block.name}</span>
          </div>
          <div>
            <div className="mb-1 text-[0.6875rem] font-medium text-muted-foreground">
              {zh ? '调用参数' : 'Arguments'}
            </div>
            <pre className="cm-work-tool-pre cm-assistant-scroll">
              <code>{detailArgs}</code>
            </pre>
          </div>
          {block.output !== undefined ? (
            <div>
              <div className="mb-1 text-[0.6875rem] font-medium text-muted-foreground">
                {zh ? '返回结果' : 'Result'}
              </div>
              <pre className="cm-work-tool-pre cm-assistant-scroll">
                <code>{block.output}</code>
              </pre>
            </div>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  )
}

export interface WorkProcessBlockProps {
  thinkingBlocks: readonly ThinkingBlock[]
  toolBlocks: readonly ToolCallBlock[]
  streaming: boolean
  startedAtIso: string
  durationMs?: number | null | undefined
  reasoningDisplay?: AssistantReasoningDisplay | undefined
  defaultOpenWhenStreaming?: boolean | undefined
  zh: boolean
}

/**
 * Unified collapsible disclosure for an assistant's reasoning and tool-call steps:
 * - While streaming: defaults to compact 2-line stepped reasoning preview window
 *   (configurable: stepped / continuous / collapsed) + compact live tool progress rows.
 * - Sticky header while expanded; counter-pinned during compositor smooth-follow.
 * - Auto-collapses cleanly when the turn finishes unless manually toggled open.
 */
export function WorkProcessBlock({
  thinkingBlocks,
  toolBlocks,
  streaming,
  startedAtIso,
  durationMs,
  reasoningDisplay = 'stepped',
  defaultOpenWhenStreaming = true,
  zh,
}: WorkProcessBlockProps): React.JSX.Element | null {
  const effectiveMode: AssistantReasoningDisplay = !defaultOpenWhenStreaming
    ? 'collapsed'
    : reasoningDisplay

  const [open, setOpen] = useState<boolean>(
    streaming && (effectiveMode === 'continuous' || toolBlocks.length > 0),
  )
  const userToggledRef = useRef(false)
  const prevStreamingRef = useRef(streaming)

  useEffect(() => {
    const wasStreaming = prevStreamingRef.current
    prevStreamingRef.current = streaming

    if (!wasStreaming && streaming && !userToggledRef.current) {
      if (effectiveMode === 'continuous' || toolBlocks.length > 0) {
        setOpen(true)
      }
    }
    if (wasStreaming && !streaming && !userToggledRef.current) {
      setOpen(false)
    }
  }, [effectiveMode, streaming, toolBlocks.length])

  useEffect(() => {
    if (streaming && !userToggledRef.current && toolBlocks.length > 0) {
      setOpen(true)
    }
  }, [streaming, toolBlocks.length])

  const hasThinking = thinkingBlocks.length > 0
  const hasTools = toolBlocks.length > 0
  if (!hasThinking && !hasTools) return null

  const activeTool = toolBlocks.find(t => t.status === 'running' || t.status === 'pending')
  const errorCount = toolBlocks.filter(t => t.status === 'error').length
  const steppedLines = useMemo(
    () => (streaming && !open && hasThinking && effectiveMode === 'stepped'
      ? extractSteppedPreviewLines(thinkingBlocks, zh)
      : []),
    [effectiveMode, hasThinking, open, streaming, thinkingBlocks, zh],
  )

  let summaryText: string
  if (streaming) {
    if (activeTool !== undefined) {
      summaryText = zh
        ? `正在${formatToolDisplayName(activeTool.name, true)}…`
        : `${formatToolDisplayName(activeTool.name, false)}…`
    } else if (hasTools) {
      summaryText = zh
        ? `正在处理 ${toolBlocks.length} 项临床步骤…`
        : `Working through ${toolBlocks.length} steps…`
    } else {
      summaryText = zh ? '正在思考临床思路…' : 'Thinking through clinical context…'
    }
  } else if (hasThinking && hasTools) {
    summaryText = zh
      ? `已完成思考并执行 ${toolBlocks.length} 项临床步骤`
      : `Thought & ran ${toolBlocks.length} tool${toolBlocks.length === 1 ? '' : 's'}`
  } else if (hasTools) {
    summaryText = zh
      ? `已执行 ${toolBlocks.length} 项临床步骤`
      : `Used ${toolBlocks.length} tool${toolBlocks.length === 1 ? '' : 's'}`
  } else {
    summaryText = zh ? '查看思考过程' : 'Thought process'
  }

  return (
    <Collapsible
      className="cm-work-process"
      data-open={open ? 'true' : 'false'}
      data-streaming={streaming ? 'true' : 'false'}
      data-testid="assistant-work-process"
      onOpenChange={(next) => {
        userToggledRef.current = true
        setOpen(next)
      }}
      open={open}
    >
      <CollapsibleTrigger
        aria-label={summaryText}
        className="group/work-trigger cm-work-process-trigger"
        data-cm-counter-pin={open && streaming ? 'true' : undefined}
        data-testid="assistant-work-process-toggle"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {streaming ? (
            <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
          ) : errorCount > 0 ? (
            <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
          ) : (
            <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className={streaming ? 'cm-waiting-text truncate font-medium' : 'truncate font-medium'}>
            {summaryText}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          {errorCount > 0 ? (
            <Badge className="px-1.5 py-0 text-[0.6875rem]" variant="destructive">
              {zh ? `${errorCount} 项失败` : `${errorCount} failed`}
            </Badge>
          ) : null}
          <LiveElapsedLabel
            durationMs={durationMs}
            running={streaming}
            startedAtIso={startedAtIso}
            zh={zh}
          />
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded/work-trigger:rotate-90"
          />
        </span>
      </CollapsibleTrigger>

      {/* Compact 2-line stepped preview window while streaming in 'stepped' mode */}
      {steppedLines.length > 0 ? (
        <Button
          aria-label={zh ? '展开完整思考过程' : 'Expand full reasoning'}
          className="cm-thinking-stepped-window h-auto rounded-none font-normal"
          data-testid="assistant-thinking-stepped-window"
          onClick={() => {
            userToggledRef.current = true
            setOpen(true)
          }}
          type="button"
          variant="ghost"
        >
          {steppedLines.map((line, index) => (
            <span className="cm-thinking-stepped-line" key={`${index}-${line.slice(0, 24)}`}>
              {line}
            </span>
          ))}
        </Button>
      ) : null}

      <CollapsiblePanel>
        <div className="cm-work-process-body">
          {thinkingBlocks.map((block, index) => (
            <div className="space-y-1" key={`thinking-${index}`}>
              {thinkingBlocks.length > 1 || hasTools ? (
                <div className="text-[0.6875rem] font-medium text-muted-foreground">
                  {zh ? '思考过程' : 'Reasoning'}
                </div>
              ) : null}
              <p className="cm-work-thinking-text">
                {block.redacted && block.thinking.length === 0
                  ? (zh ? '模型内部推理过程（服务商已隐藏原始文本）' : 'Internal reasoning (redacted by provider)')
                  : block.thinking}
              </p>
            </div>
          ))}

          {toolBlocks.length > 0 ? (
            <div className="cm-process-column space-y-1">
              {toolBlocks.map(block => (
                <ToolRow block={block} key={block.callId} zh={zh} />
              ))}
            </div>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  )
}
