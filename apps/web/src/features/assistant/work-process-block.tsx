import { toAgentHisToolName } from '@clinmesh/contracts/agent-capabilities'
import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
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
import { isReducedMotionActive } from './assistant-stream-motion.ts'
import type { AssistantReasoningDisplay } from './assistant-ux-storage.ts'
import {
  formatToolArgumentsForDetail,
  formatToolDisplayName,
  summarizeToolArguments,
} from './tool-display-labels.ts'

type ThinkingBlock = Extract<AgentContentBlock, { type: 'thinking' }>
type ToolCallBlock = Extract<AgentContentBlock, { type: 'tool-call' }>

export type CoalescedToolEntry =
  | { kind: 'single'; key: string; block: ToolCallBlock }
  | { kind: 'group'; key: string; name: string; blocks: readonly ToolCallBlock[] }

const READ_ONLY_HIS_TOOL_NAMES = new Set<string>(
  hisOperationCatalog
    .filter(op => op.risk === 'read')
    .map(op => toAgentHisToolName(op.id)),
)

const READ_ONLY_EXACT_TOOLS = new Set<string>([
  'macro_clinical_briefing',
  'tool_search',
  'load_ui_guidelines',
  'read_artifact',
  'list_artifacts',
])

const WRITE_TOOL_HINT_RE = /(create|update|write|submit|sign|prescribe|order|delete|remove|cancel|discharge|admit|dispense|show_widget|show_openui_widget|approve|reject)/i
const READ_ONLY_TOOL_RE = /^(his_[a-z0-9_]*_(read|get|list|search|query|detail|summary|lookup|view|timeline|history|trend)|read_|get_|list_|search_|query_|find_|fetch_|inspect_|load_)/i

/**
 * Determines whether a tool call is a safe read-only lookup eligible for
 * consecutive single-column coalescing (`×N`).
 * Uses `hisOperationCatalog` typed `risk === 'read'` as primary source of truth.
 */
export function isReadOnlyClinicalTool(toolName: string): boolean {
  if (READ_ONLY_HIS_TOOL_NAMES.has(toolName) || READ_ONLY_EXACT_TOOLS.has(toolName)) return true
  if (WRITE_TOOL_HINT_RE.test(toolName)) return false
  return READ_ONLY_TOOL_RE.test(toolName)
}

/**
 * Coalesces consecutive read-only tool calls sharing the same tool name
 * into a single expandable row with a `×N` count badge so multi-lookup bursts
 * stay calm and scannable in the process card.
 */
export function coalesceReadOnlyToolBlocks(
  blocks: readonly ToolCallBlock[],
): readonly CoalescedToolEntry[] {
  const result: CoalescedToolEntry[] = []
  let i = 0
  while (i < blocks.length) {
    const current = blocks[i]!
    if (!isReadOnlyClinicalTool(current.name)) {
      result.push({ kind: 'single', key: current.callId, block: current })
      i += 1
      continue
    }

    let j = i + 1
    while (j < blocks.length && blocks[j]?.name === current.name) {
      j += 1
    }
    const runLen = j - i
    if (runLen >= 2) {
      const grouped = blocks.slice(i, j)
      result.push({
        kind: 'group',
        key: `group-${current.callId}`,
        name: current.name,
        blocks: grouped,
      })
    } else {
      result.push({ kind: 'single', key: current.callId, block: current })
    }
    i = j
  }
  return result
}

/**
 * Module-level expansion registry keyed by tool callId / group key so rows opened during
 * streaming stay expanded across live-* -> entry-* remounts.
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
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      setNow(Date.now())
    }, 1000)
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

/**
 * Expanded reasoning teleprompter window: while streaming, gently advances
 * viewport focus on a calm 840ms cadence unless the reader scrolls manually.
 */
function ThinkingTeleprompter({
  blocks,
  hasTools,
  streaming,
  zh,
}: {
  blocks: readonly ThinkingBlock[]
  hasTools: boolean
  streaming: boolean
  zh: boolean
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const userPausedRef = useRef(false)
  const programmaticScrollRef = useRef(false)
  const programmaticTimerRef = useRef<number | null>(null)
  const userGestureActiveRef = useRef(false)
  const lastScrollTopRef = useRef(0)

  useEffect(() => {
    if (!streaming || typeof window === 'undefined') {
      userPausedRef.current = false
      programmaticScrollRef.current = false
      userGestureActiveRef.current = false
      return
    }
    const el = scrollRef.current
    if (!el) return
    lastScrollTopRef.current = el.scrollTop

    const clearProgrammaticFlag = () => {
      programmaticScrollRef.current = false
      if (programmaticTimerRef.current !== null) {
        window.clearTimeout(programmaticTimerRef.current)
        programmaticTimerRef.current = null
      }
    }

    const onWheel = (event: WheelEvent) => {
      clearProgrammaticFlag()
      if (event.deltaY < 0) {
        userPausedRef.current = true
        return
      }
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
      userPausedRef.current = distFromBottom > 18
    }

    const onGestureStart = () => {
      clearProgrammaticFlag()
      userGestureActiveRef.current = true
    }

    const onGestureEnd = () => {
      userGestureActiveRef.current = false
    }

    const onScroll = () => {
      const currentTop = el.scrollTop
      const distFromBottom = el.scrollHeight - currentTop - el.clientHeight
      const scrolledUp = currentTop < lastScrollTopRef.current - 1
      lastScrollTopRef.current = currentTop
      if (distFromBottom <= 18) {
        userPausedRef.current = false
        return
      }
      if (!programmaticScrollRef.current && (scrolledUp || userGestureActiveRef.current)) {
        userPausedRef.current = true
      }
    }

    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('touchstart', onGestureStart, { passive: true })
    el.addEventListener('touchend', onGestureEnd, { passive: true })
    el.addEventListener('pointerdown', onGestureStart, { passive: true })
    el.addEventListener('pointerup', onGestureEnd, { passive: true })
    el.addEventListener('scroll', onScroll, { passive: true })

    const timer = window.setInterval(() => {
      if (userPausedRef.current || (typeof document !== 'undefined' && document.hidden)) return
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight)
      if (targetTop <= el.scrollTop + 2) return
      clearProgrammaticFlag()
      userGestureActiveRef.current = false
      programmaticScrollRef.current = true
      programmaticTimerRef.current = window.setTimeout(() => {
        programmaticScrollRef.current = false
        programmaticTimerRef.current = null
      }, 800)
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({
          top: targetTop,
          behavior: isReducedMotionActive() ? 'auto' : 'smooth',
        })
      } else {
        el.scrollTop = targetTop
      }
    }, 840)

    return () => {
      window.clearInterval(timer)
      clearProgrammaticFlag()
      userGestureActiveRef.current = false
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('touchstart', onGestureStart)
      el.removeEventListener('touchend', onGestureEnd)
      el.removeEventListener('pointerdown', onGestureStart)
      el.removeEventListener('pointerup', onGestureEnd)
      el.removeEventListener('scroll', onScroll)
    }
  }, [streaming])

  return (
    <div className="cm-work-process-row py-1.5">
      {blocks.length > 1 || hasTools ? (
        <div className="mb-1 text-[0.6875rem] font-medium text-muted-foreground">
          {zh ? '思考过程' : 'Reasoning'}
        </div>
      ) : null}
      <div
        className="cm-thinking-teleprompter cm-assistant-scroll"
        data-streaming={streaming ? 'true' : 'false'}
        data-testid="assistant-thinking-teleprompter"
        ref={scrollRef}
      >
        {blocks.map((block, index) => (
          <p className="cm-work-thinking-text" key={`thinking-${index}`}>
            {block.redacted && block.thinking.length === 0
              ? (zh ? '模型内部推理过程（服务商已隐藏原始文本）' : 'Internal reasoning (redacted by provider)')
              : block.thinking}
          </p>
        ))}
      </div>
    </div>
  )
}

function ToolCallDetailCard({
  block,
  headerLabel,
  statusText,
  open,
  zh,
  testId,
}: {
  block: ToolCallBlock
  headerLabel: string
  statusText?: string | undefined
  open: boolean
  zh: boolean
  testId?: string | undefined
}): React.JSX.Element {
  const detailArgs = useMemo(
    () => (open ? formatToolArgumentsForDetail(block.name, block.argumentsJson, zh) : ''),
    [block.argumentsJson, block.name, open, zh],
  )
  return (
    <div className="cm-work-tool-detail" data-testid={testId}>
      <div className="flex items-center justify-between gap-2 font-mono text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          <WrenchIcon aria-hidden="true" className="size-3 shrink-0" />
          <span className="truncate">{headerLabel}</span>
        </span>
        {statusText ? <span className="shrink-0 font-sans">{statusText}</span> : null}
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
  )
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

  return (
    <div className="cm-work-process-row py-0.5">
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
          <ToolCallDetailCard
            block={block}
            headerLabel={friendlyName}
            open={open}
            testId="assistant-tool-detail"
            zh={zh}
          />
        </CollapsiblePanel>
      </Collapsible>
    </div>
  )
}

function ToolGroupRow({
  groupKey,
  name,
  blocks,
  zh,
}: {
  groupKey: string
  name: string
  blocks: readonly ToolCallBlock[]
  zh: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(() => expandedToolCallIds.has(groupKey))
  const friendlyName = formatToolDisplayName(name, zh)
  const hasRunning = blocks.some(b => b.status === 'running' || b.status === 'pending')
  const errorCount = blocks.filter(b => b.status === 'error').length
  const doneCount = blocks.filter(b => b.status === 'done').length

  const statusLabel = hasRunning
    ? (zh ? `执行中 ${doneCount}/${blocks.length}` : `Running ${doneCount}/${blocks.length}`)
    : errorCount > 0
      ? (zh ? `${errorCount} 项失败` : `${errorCount} failed`)
      : (zh ? `已完成 ${blocks.length} 次` : `Done (${blocks.length})`)

  return (
    <div className="cm-work-process-row py-0.5">
      <Collapsible
        className="rounded-md"
        onOpenChange={(next) => {
          setOpen(next)
          if (next) expandedToolCallIds.add(groupKey)
          else expandedToolCallIds.delete(groupKey)
        }}
        open={open}
      >
        <CollapsibleTrigger
          aria-label={`${friendlyName} ×${blocks.length} (${name})`}
          className="group/tool-trigger cm-work-tool-trigger"
          data-testid="assistant-tool-group-toggle"
        >
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
            {hasRunning ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
            ) : errorCount > 0 ? (
              <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
            ) : (
              <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
            )}
            <span className="truncate font-medium">{friendlyName}</span>
            <Badge
              className="cm-rolling-num px-1.5 py-0 font-mono text-[0.6875rem] tabular-nums"
              data-testid="assistant-tool-group-count"
              variant="outline"
            >
              ×{blocks.length}
            </Badge>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <Badge
              className="px-1.5 py-0 text-[0.6875rem]"
              variant={errorCount > 0 ? 'destructive' : 'secondary'}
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
          <div className="space-y-1.5 pb-1.5" data-testid="assistant-tool-detail">
            {blocks.map((block, index) => {
              const summary = summarizeToolArguments(block.name, block.argumentsJson, zh)
              const stepStatus = block.status === 'error'
                ? (zh ? '失败' : 'Error')
                : block.status === 'done'
                  ? (zh ? '已完成' : 'Done')
                  : (zh ? '执行中' : 'Running')
              return (
                <ToolCallDetailCard
                  block={block}
                  headerLabel={summary ? `#${index + 1} · ${summary}` : `#${index + 1} · ${friendlyName}`}
                  key={block.callId}
                  open={open}
                  statusText={stepStatus}
                  zh={zh}
                />
              )
            })}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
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
 * Unified single-column collapsible disclosure for an assistant's reasoning and tool-call steps:
 * - While streaming: defaults to compact 2-line stepped reasoning preview window
 *   (configurable: stepped / continuous / collapsed) + compact live tool progress rows.
 * - Consecutive read-only clinical lookups of the same tool coalesce into a single `×N` row.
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
    streaming && (effectiveMode === 'continuous' || (effectiveMode !== 'collapsed' && toolBlocks.length > 0)),
  )
  const userToggledRef = useRef(false)
  const prevStreamingRef = useRef(streaming)
  const prevEffectiveModeRef = useRef(effectiveMode)
  const prevToolCountRef = useRef(toolBlocks.length)

  useEffect(() => {
    const wasStreaming = prevStreamingRef.current
    const prevMode = prevEffectiveModeRef.current
    const prevToolCount = prevToolCountRef.current
    prevStreamingRef.current = streaming
    prevEffectiveModeRef.current = effectiveMode
    prevToolCountRef.current = toolBlocks.length

    if (streaming && prevMode !== effectiveMode) {
      userToggledRef.current = false
      setOpen(effectiveMode === 'continuous')
      return
    }
    if (!wasStreaming && streaming && !userToggledRef.current) {
      if (effectiveMode === 'continuous' || (effectiveMode !== 'collapsed' && toolBlocks.length > 0)) {
        setOpen(true)
      }
      return
    }
    if (streaming && !userToggledRef.current && effectiveMode !== 'collapsed' && toolBlocks.length > prevToolCount) {
      setOpen(true)
      return
    }
    if (wasStreaming && !streaming && !userToggledRef.current) {
      setOpen(false)
    }
  }, [effectiveMode, streaming, toolBlocks.length])

  const hasThinking = thinkingBlocks.length > 0
  const hasTools = toolBlocks.length > 0

  const steppedLines = useMemo(
    () => (streaming && !open && hasThinking && effectiveMode === 'stepped'
      ? extractSteppedPreviewLines(thinkingBlocks, zh)
      : []),
    [effectiveMode, hasThinking, open, streaming, thinkingBlocks, zh],
  )

  const coalescedTools = useMemo(
    () => coalesceReadOnlyToolBlocks(toolBlocks),
    [toolBlocks],
  )

  if (!hasThinking && !hasTools) return null

  const activeTool = toolBlocks.find(t => t.status === 'running' || t.status === 'pending')
  const errorCount = toolBlocks.filter(t => t.status === 'error').length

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
      className="cm-work-process cm-work-process-column"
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
        <div className="cm-work-process-body cm-assistant-scroll">
          {hasThinking ? (
            <ThinkingTeleprompter
              blocks={thinkingBlocks}
              hasTools={hasTools}
              streaming={streaming}
              zh={zh}
            />
          ) : null}

          {coalescedTools.map(entry => (
            entry.kind === 'group' ? (
              <ToolGroupRow
                blocks={entry.blocks}
                groupKey={entry.key}
                key={entry.key}
                name={entry.name}
                zh={zh}
              />
            ) : (
              <ToolRow block={entry.block} key={entry.key} zh={zh} />
            )
          ))}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  )
}
