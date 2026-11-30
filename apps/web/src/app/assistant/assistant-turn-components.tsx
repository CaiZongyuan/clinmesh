import type {
  AgentContentBlock,
  AgentDevReflection,
  AgentDevReflectionCategory,
  AgentPendingApproval,
  AgentRetryState,
  AgentSessionMessage,
  AgentUiBridgeRequest,
} from '@clinmesh/contracts/agent-sessions'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@clinmesh/ui/components/popover'
import {
  ArrowUpRightIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  GitForkIcon,
  LayersIcon,
  ListTreeIcon,
  MessageSquareQuoteIcon,
  Minimize2Icon,
  PencilIcon,
  QuoteIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  StethoscopeIcon,
  TimerIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { MarkdownRenderer } from '../markdown-renderer.tsx'
import { AgentContentRenderer } from './agent-content-renderer.tsx'
import {
  AssistantWaitingLine,
  type AssistantWaitingPhase,
} from './assistant-waiting-line.tsx'
import { useAssistantUxPreferences } from './assistant-ux-storage.ts'
import { formatTokenCount } from './context-composition-bar.tsx'
import { formatToolDisplayName, resolveToolWaitingPhase } from './tool-display-labels.ts'

export function extractMessagePlainText(message: AgentSessionMessage): string {
  return message.blocks
    .filter((block): block is Extract<AgentContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Groups consecutive assistant messages from a multi-step tool-calling turn into a single
 * cohesive reply turn while preserving exact block order and final telemetry/entryId.
 */
export function groupConversationMessages(
  messages: readonly AgentSessionMessage[],
): AgentSessionMessage[] {
  const grouped: AgentSessionMessage[] = []
  for (const msg of messages) {
    const prev = grouped[grouped.length - 1]
    if (msg.role === 'assistant' && prev !== undefined && prev.role === 'assistant') {
      const mergedDuration = (prev.durationMs ?? 0) + (msg.durationMs ?? 0)
      grouped[grouped.length - 1] = {
        ...prev,
        id: prev.id,
        entryId: msg.entryId ?? prev.entryId,
        blocks: [...prev.blocks, ...msg.blocks],
        stopReason: msg.stopReason,
        errorMessage: msg.errorMessage ?? prev.errorMessage,
        streaming: prev.streaming || msg.streaming,
        model: msg.model ?? prev.model ?? null,
        provider: msg.provider ?? prev.provider ?? null,
        durationMs: mergedDuration > 0 ? mergedDuration : null,
        ttftMs: prev.ttftMs ?? msg.ttftMs ?? null,
        tokensPerSecond: msg.tokensPerSecond ?? prev.tokensPerSecond ?? null,
        usage: msg.usage ?? prev.usage ?? null,
        modelCallId: msg.modelCallId ?? prev.modelCallId ?? null,
      }
      continue
    }
    grouped.push(msg)
  }
  return grouped
}

const DEV_REFLECTION_CATEGORY_LABELS: Readonly<Record<AgentDevReflectionCategory, { zh: string; en: string }>> = {
  'missing-field': { zh: '字段缺失', en: 'Missing field' },
  'schema-friction': { zh: '参数契约摩擦', en: 'Schema friction' },
  'version-conflict': { zh: '乐观锁版本冲突', en: 'Version conflict' },
  'approval-fatigue': { zh: '审批打断过多', en: 'Approval fatigue' },
  'slow-loop': { zh: '多步往返偏慢', en: 'Slow multi-step loop' },
  'ui-bridge-mismatch': { zh: '界面桥接偏差', en: 'UI bridge mismatch' },
  'prompt-gap': { zh: '提示词或指引缺口', en: 'Prompt / playbook gap' },
  'tool-error': { zh: '工具执行失败', en: 'Tool execution error' },
}

function buildDevReflectionCopyBrief(reflection: AgentDevReflection): string {
  return [
    `# [ClinMesh Dev Reflection] ${reflection.title}`,
    `- 分类：${reflection.category}`,
    `- 涉及工具：${reflection.affectedTools.join(', ') || '无'}`,
    `- 遥测：${reflection.telemetry.turnToolCalls} 次调用 / ${reflection.telemetry.turnErrors} 次失败 / ${reflection.telemetry.turnApprovals} 次审批 / ${reflection.telemetry.turnDurationMs}ms`,
    `- 现象：${reflection.symptom}`,
    `- 根因假设：${reflection.rootCause}`,
    `- 建议改造：${reflection.suggestedFix}`,
  ].join('\n')
}

export function DevReflectionCard({
  reflection,
  pending,
  onAction,
  onCopy,
  zh,
}: {
  reflection: AgentDevReflection
  pending: boolean
  onAction: (reflectionId: string, action: 'save' | 'dismiss') => void
  onCopy?: ((brief: string) => void) | undefined
  zh: boolean
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const categoryLabel = DEV_REFLECTION_CATEGORY_LABELS[reflection.category]

  const handleCopyBrief = async () => {
    const brief = buildDevReflectionCopyBrief(reflection)
    if (onCopy !== undefined) {
      onCopy(brief)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_600)
      return
    }
    try {
      await navigator.clipboard?.writeText(brief)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_600)
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  return (
    <div
      aria-label={reflection.title}
      className="flex flex-col gap-2 rounded-lg border border-info/50 bg-info/10 p-2.5 text-xs"
      data-testid="assistant-dev-reflection-card"
      role="region"
    >
      <div className="flex items-start gap-2">
        <SparklesIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-info" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-foreground">{reflection.title}</span>
            <Badge className="px-1.5 py-0 text-[0.625rem]" variant="secondary">
              {zh ? '开发期优化建议' : 'Dev reflection'}
            </Badge>
            <Badge className="px-1.5 py-0 text-[0.625rem]" variant="outline">
              {zh ? categoryLabel.zh : categoryLabel.en}
            </Badge>
          </div>
          <p className="text-[0.75rem] leading-snug text-muted-foreground">{reflection.symptom}</p>
        </div>
      </div>

      <div className="space-y-1 rounded-md border border-border/70 bg-background/85 px-2.5 py-2 text-[0.75rem] leading-snug">
        <div>
          <span className="font-medium text-foreground">{zh ? '根因判断：' : 'Root cause: '}</span>
          <span className="text-muted-foreground">{reflection.rootCause}</span>
        </div>
        <div>
          <span className="font-medium text-foreground">{zh ? '建议改造：' : 'Suggested fix: '}</span>
          <span className="text-foreground">{reflection.suggestedFix}</span>
        </div>
        {reflection.affectedTools.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <span className="text-[0.6875rem] text-muted-foreground">{zh ? '涉及工具：' : 'Tools:'}</span>
            {reflection.affectedTools.map(tool => (
              <code
                className="rounded border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-[0.625rem] text-foreground"
                key={tool}
              >
                {tool}
              </code>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        {reflection.status === 'saved' && reflection.savedPath ? (
          <span
            className="truncate font-mono text-[0.6875rem] text-foreground"
            data-testid="assistant-dev-reflection-saved-path"
          >
            {zh ? `已记录：${reflection.savedPath}` : `Saved: ${reflection.savedPath}`}
          </span>
        ) : (
          <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
            {zh
              ? `本轮 ${reflection.telemetry.turnToolCalls} 次调用 · ${reflection.telemetry.turnErrors} 次失败 · ${(reflection.telemetry.turnDurationMs / 1000).toFixed(1)}s（可在设置 → 开发者 → 工具调用反思调整阈值）`
              : `${reflection.telemetry.turnToolCalls} calls · ${reflection.telemetry.turnErrors} errors · ${(reflection.telemetry.turnDurationMs / 1000).toFixed(1)}s (tune in Settings → Developer)`}
          </span>
        )}

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            data-testid="assistant-dev-reflection-copy"
            onClick={() => { void handleCopyBrief() }}
            size="xs"
            type="button"
            variant="ghost"
          >
            {copied ? <CheckIcon aria-hidden="true" className="size-3 text-success" /> : <CopyIcon aria-hidden="true" className="size-3" />}
            {copied ? (zh ? '已复制简报' : 'Copied') : (zh ? '复制研发简报' : 'Copy brief')}
          </Button>
          <Button
            data-testid="assistant-dev-reflection-dismiss"
            disabled={pending}
            onClick={() => onAction(reflection.reflectionId, 'dismiss')}
            size="xs"
            type="button"
            variant="outline"
          >
            {zh ? '忽略' : 'Dismiss'}
          </Button>
          {reflection.status !== 'saved' ? (
            <Button
              data-testid="assistant-dev-reflection-save"
              disabled={pending}
              onClick={() => onAction(reflection.reflectionId, 'save')}
              size="xs"
              type="button"
              variant="default"
            >
              <CheckIcon aria-hidden="true" className="size-3.5" />
              {zh ? '记录到反思队列' : 'Save reflection'}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function ClinicianApprovalCard({
  approval,
  pending,
  onDecision,
  zh,
}: {
  approval: AgentPendingApproval
  pending: boolean
  onDecision: (approvalId: string, approved: boolean) => void
  zh: boolean
}): React.JSX.Element {
  const details = approval.details ?? []
  return (
    <div
      aria-label={approval.title}
      className="flex flex-col gap-2 rounded-lg border border-warning/60 bg-warning/10 p-2.5 text-xs"
      data-testid="assistant-approval-card"
      role="region"
    >
      <div className="flex items-start gap-2">
        <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-foreground">{approval.title}</span>
            <Badge className="px-1.5 py-0 text-[0.625rem]" variant="outline">
              {zh ? '需医生确认' : 'Confirmation required'}
            </Badge>
          </div>
          <p className="text-[0.75rem] leading-snug text-muted-foreground">{approval.summary}</p>
        </div>
      </div>

      {details.length > 0 ? (
        <ul
          className="max-h-48 space-y-1 overflow-auto rounded-md border border-border/70 bg-background/85 px-2.5 py-2"
          data-testid="assistant-approval-details"
        >
          {details.map((item, idx) => (
            <li className="flex items-start gap-1.5 text-[0.75rem] leading-snug" key={`${item.label}-${idx}`}>
              {item.badge ? (
                <Badge className="mt-0.5 shrink-0 px-1.5 py-0 text-[0.625rem]" variant="secondary">
                  {item.badge}
                </Badge>
              ) : (
                <span className="mt-0.5 shrink-0 font-mono text-[0.6875rem] text-muted-foreground">{idx + 1}.</span>
              )}
              <div className="min-w-0 flex-1">
                <span className="font-medium text-foreground">{item.label}</span>
                {item.value ? (
                  <span className="text-muted-foreground">：{item.value}</span>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <details className="min-w-0 flex-1">
          <summary className="cursor-pointer select-none text-[0.6875rem] text-muted-foreground hover:text-foreground">
            {zh ? '高级技术参数' : 'Technical parameters'}
          </summary>
          <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded border border-border/70 bg-background/80 p-1.5 font-mono text-[0.625rem] text-muted-foreground">
            {approval.argumentsPreview}
          </pre>
        </details>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            data-testid="assistant-approval-reject"
            disabled={pending}
            onClick={() => onDecision(approval.approvalId, false)}
            size="xs"
            type="button"
            variant="outline"
          >
            {zh ? '拒绝' : 'Reject'}
          </Button>
          <Button
            data-testid="assistant-approval-approve"
            disabled={pending}
            onClick={() => onDecision(approval.approvalId, true)}
            size="xs"
            type="button"
            variant="default"
          >
            <CheckIcon aria-hidden="true" className="size-3.5" />
            {zh ? '确认执行' : 'Approve & Run'}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * Shown in full-screen /chat when a case-linked session pauses on a workspace UI bridge
 * request (`ui_*`), guiding the clinician back to the clinical workbench rather than hanging.
 */
export function PendingUiBridgeBanner({
  requests,
  onJumpToWorkbench,
  zh,
}: {
  requests: readonly AgentUiBridgeRequest[]
  onJumpToWorkbench: () => void
  zh: boolean
}): React.JSX.Element | null {
  if (requests.length === 0) return null
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/50 bg-info/10 px-3 py-2 text-xs"
      data-testid="chat-pending-ui-bridge-banner"
      role="status"
    >
      <div className="flex min-w-0 items-center gap-2">
        <StethoscopeIcon aria-hidden="true" className="size-4 shrink-0 text-info" />
        <div className="min-w-0">
          <div className="font-medium text-foreground">
            {zh ? '当前步骤需在临床工作台界面执行' : 'This step requires the clinical workbench surface'}
          </div>
          <div className="text-[0.6875rem] text-muted-foreground">
            {zh
              ? `全屏聊天未挂载临床表单，请切回临床工作台自动续跑 ${requests.length} 项界面操作。`
              : `Clinical forms are not mounted in /chat. Return to the workbench to execute ${requests.length} pending UI action(s).`}
          </div>
        </div>
      </div>
      <Button
        data-testid="chat-jump-to-workbench-btn"
        onClick={onJumpToWorkbench}
        size="xs"
        type="button"
        variant="default"
      >
        <span>{zh ? '切回临床工作台继续' : 'Switch to Workbench'}</span>
        <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
      </Button>
    </div>
  )
}

export function RetryCountdownBanner({
  retryState,
  retryPending,
  onRetryNow,
  zh,
}: {
  retryState: AgentRetryState
  retryPending: boolean
  onRetryNow: () => void
  zh: boolean
}): React.JSX.Element {
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [retryState.retryAt])

  const retryAtMs = Date.parse(retryState.retryAt)
  const remainingSec = Number.isFinite(retryAtMs)
    ? Math.max(0, Math.ceil((retryAtMs - nowMs) / 1_000))
    : 0

  return (
    <div className="cm-retry-banner" data-testid="assistant-retry-banner" role="status">
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <TimerIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
          <span>
            {retryState.isRateLimited
              ? (zh ? '模型触发速率限制（自动退避中）' : 'Rate limited — auto backoff')
              : (zh ? '请求短暂异常（自动重试中）' : 'Transient error — auto retry')}
          </span>
          <Badge className="px-1 py-0 text-[0.625rem] tabular-nums" variant="outline">
            {zh ? `第 ${retryState.attempt} 次 · ${remainingSec}s` : `#${retryState.attempt} · ${remainingSec}s`}
          </Badge>
        </div>
        <p className="truncate text-[0.6875rem] text-muted-foreground">{retryState.error}</p>
      </div>
      <Button
        aria-label={zh ? '立即跳过倒计时并重试' : 'Retry immediately'}
        className="h-6 shrink-0 px-2 text-xs"
        data-testid="assistant-retry-now-btn"
        disabled={retryPending}
        onClick={onRetryNow}
        size="xs"
        type="button"
        variant="outline"
      >
        <RefreshCwIcon aria-hidden="true" className="size-3" data-icon="inline-start" />
        {zh ? '立即重试' : 'Retry now'}
      </Button>
    </div>
  )
}

export function SystemBoundaryView({
  message,
  zh,
}: {
  message: AgentSessionMessage
  zh: boolean
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const text = extractMessagePlainText(message)
  const isCompaction = Boolean(message.isCompactionSummary)

  return (
    <div
      className="cm-system-boundary"
      data-role="system"
      data-testid={isCompaction ? 'assistant-compaction-divider' : 'assistant-reset-divider'}
    >
      <div className="cm-system-boundary-line">
        {isCompaction ? (
          <Button
            aria-expanded={expanded}
            aria-label={zh ? '展开或折叠上下文压缩摘要' : 'Toggle compacted context summary'}
            className="h-6 gap-1 rounded-full border border-border bg-muted/60 px-2.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
            onClick={() => setExpanded(prev => !prev)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Minimize2Icon aria-hidden="true" className="size-3 text-warning" />
            <span>{zh ? '已压缩早期上下文摘要' : 'Earlier context compacted'}</span>
            {expanded ? (
              <ChevronDownIcon aria-hidden="true" className="size-3" />
            ) : (
              <ChevronRightIcon aria-hidden="true" className="size-3" />
            )}
          </Button>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-[0.6875rem]">
            <RotateCcwIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '上下文窗口已重置' : 'Context window reset'}</span>
          </span>
        )}
      </div>

      {expanded && text.length > 0 ? (
        <div className="w-full rounded-lg border border-border bg-muted/40 p-2.5 text-xs text-muted-foreground">
          <MarkdownRenderer content={text} />
        </div>
      ) : null}
    </div>
  )
}

export interface AssistantTurnViewProps {
  message: AgentSessionMessage
  isLatestAssistant: boolean
  isNewlySentUser?: boolean | undefined
  isRunning: boolean
  isEditingBranch: boolean
  canRetry: boolean
  retryPending: boolean
  forkPending: boolean
  showLiveThinking: boolean
  onRetry: () => void
  onInspectCall: (callId: string | null) => void
  onQuoteText: (text: string) => void
  onSideChatQuote: (text: string) => void
  onForkAtEntry: (entryId: number) => void
  onEditAndBranch?: ((message: AgentSessionMessage) => void) | undefined
  onTextSelection?: ((selectedText: string) => void) | undefined
  renderExtensionBlock?: ((block: AgentContentBlock) => React.ReactNode) | undefined
  zh: boolean
}

export function AssistantTurnView({
  message,
  isLatestAssistant,
  isNewlySentUser = false,
  isRunning,
  isEditingBranch,
  canRetry,
  retryPending,
  forkPending,
  showLiveThinking,
  onRetry,
  onInspectCall,
  onQuoteText,
  onSideChatQuote,
  onForkAtEntry,
  onEditAndBranch,
  onTextSelection,
  renderExtensionBlock,
  zh,
}: AssistantTurnViewProps): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const ux = useAssistantUxPreferences()

  if (message.role === 'system') {
    return <SystemBoundaryView message={message} zh={zh} />
  }

  if (message.role === 'user') {
    const text = extractMessagePlainText(message)
    const enterClass = isNewlySentUser && ux.messageEnter !== 'off'
      ? (ux.messageEnter === 'flight' ? ' cm-user-enter-flight' : ' cm-user-enter-grow')
      : ''

    return (
      <div
        className={`cm-user-turn-wrap${enterClass}`}
        data-editing={isEditingBranch ? 'true' : 'false'}
        data-role="user"
        data-testid="assistant-user-turn"
        data-turn-anchor={message.id}
      >
        <div
          className={isEditingBranch
            ? 'max-w-[88%] rounded-2xl bg-secondary px-3.5 py-2.5 text-sm leading-relaxed text-secondary-foreground ring-2 ring-info/60'
            : 'max-w-[88%] rounded-2xl bg-secondary px-3.5 py-2.5 text-sm leading-relaxed text-secondary-foreground'}
        >
          <p className="whitespace-pre-wrap break-words">{text}</p>
        </div>
        {onEditAndBranch !== undefined ? (
          <div className="cm-user-turn-actions">
            {isEditingBranch ? (
              <Badge className="px-1.5 py-0 text-[0.625rem]" variant="secondary">
                {zh ? '正在编辑以分支' : 'Editing for branch'}
              </Badge>
            ) : (
              <Button
                aria-label={zh ? '从这条提问编辑并创建新分支' : 'Edit and branch from this prompt'}
                className="h-5 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                data-testid="assistant-edit-branch-btn"
                disabled={isRunning || forkPending}
                onClick={() => onEditAndBranch(message)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <PencilIcon aria-hidden="true" className="size-2.5" />
                <span>{zh ? '编辑并分支' : 'Edit & branch'}</span>
              </Button>
            )}
          </div>
        ) : null}
      </div>
    )
  }

  const plainMarkdown = extractMessagePlainText(message)
  const hasVisibleBlocks = message.blocks.length > 0
  const runningTool = [...message.blocks]
    .reverse()
    .find(
      (b): b is Extract<AgentContentBlock, { type: 'tool-call' }> =>
        b.type === 'tool-call' && (b.status === 'running' || b.status === 'pending'),
    )
  const lastBlock = message.blocks[message.blocks.length - 1]
  const waitingPhase: AssistantWaitingPhase = runningTool !== undefined
    ? resolveToolWaitingPhase(runningTool.name)
    : lastBlock?.type === 'thinking'
      ? 'thinking'
      : 'connecting'
  const waitingLabel = runningTool !== undefined
    ? (zh ? `正在${formatToolDisplayName(runningTool.name, true)}…` : `${formatToolDisplayName(runningTool.name, false)}…`)
    : undefined

  const handleCopy = async () => {
    if (plainMarkdown.length === 0) return
    try {
      await navigator.clipboard?.writeText(plainMarkdown)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_600)
    } catch {
      // Ignore clipboard failures in headless/restricted environments.
    }
  }

  const handleProseMouseUp = () => {
    if (onTextSelection === undefined) return
    const selected = window.getSelection?.()?.toString().trim() ?? ''
    if (selected.length >= 4 && selected.length <= 2_000) {
      onTextSelection(selected)
    }
  }

  const telemetryParts: string[] = []
  if (message.ttftMs != null && message.ttftMs > 0) {
    telemetryParts.push(`TTFT ${(message.ttftMs / 1000).toFixed(1)}s`)
  }
  if (message.tokensPerSecond != null && message.tokensPerSecond > 0) {
    telemetryParts.push(`${message.tokensPerSecond.toFixed(1)} tok/s`)
  }

  return (
    <article
      className="cm-assistant-turn"
      data-role="assistant"
      data-streaming={message.streaming ? 'true' : 'false'}
      data-testid="assistant-reply-turn"
    >
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <BotIcon aria-hidden="true" className="size-3.5 text-foreground/80" />
        <span className="font-medium text-foreground">{zh ? '临床助手' : 'Clinician Assistant'}</span>
        {message.model ? (
          <span className="truncate font-mono text-[0.6875rem] text-muted-foreground">
            {message.model}
          </span>
        ) : null}
        {message.streaming ? (
          <span className="inline-flex items-center gap-1 text-info" role="status">
            <span aria-hidden="true" className="cm-assistant-running-dot" data-indicator={ux.ongoingIndicator} />
            <span className="cm-waiting-text text-[0.6875rem]">{zh ? '生成中…' : 'Streaming…'}</span>
          </span>
        ) : null}
      </div>

      <AgentContentRenderer
        blocks={message.blocks}
        durationMs={message.durationMs}
        messageId={message.id}
        onProseMouseUp={handleProseMouseUp}
        reasoningDisplay={ux.reasoningDisplay}
        renderExtensionBlock={renderExtensionBlock}
        showLiveThinking={showLiveThinking}
        startedAtIso={message.createdAt}
        streamReveal={ux.streamReveal}
        streaming={message.streaming}
        zh={zh}
      />

      {message.streaming && (!hasVisibleBlocks || runningTool !== undefined) ? (
        <div data-cm-counter-pin="true">
          <AssistantWaitingLine
            detailLabel={waitingLabel}
            phase={waitingPhase}
            zh={zh}
          />
        </div>
      ) : null}

      {message.errorMessage !== null && message.errorMessage.length > 0 ? (
        <p className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {message.errorMessage}
        </p>
      ) : null}

      {!message.streaming ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="cm-turn-actions">
            {plainMarkdown.length > 0 ? (
              <>
                <Button
                  aria-label={zh ? '复制助手回复' : 'Copy assistant reply'}
                  className="h-6 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                  data-testid="assistant-copy-reply"
                  onClick={() => void handleCopy()}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {copied ? (
                    <>
                      <CheckIcon aria-hidden="true" className="size-3 text-success" />
                      <span>{zh ? '已复制' : 'Copied'}</span>
                    </>
                  ) : (
                    <>
                      <CopyIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '复制' : 'Copy'}</span>
                    </>
                  )}
                </Button>

                <Button
                  aria-label={zh ? '引用此条助手回复到输入框' : 'Quote this reply into composer'}
                  className="h-6 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                  data-testid="assistant-quote-reply"
                  onClick={() => onQuoteText(plainMarkdown.slice(0, 400))}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <QuoteIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '引用' : 'Quote'}</span>
                </Button>

                <Button
                  aria-label={zh ? '针对此条回复打开侧边追问' : 'Open side chat about this reply'}
                  className="h-6 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                  data-testid="assistant-side-reply"
                  onClick={() => onSideChatQuote(plainMarkdown.slice(0, 600))}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <MessageSquareQuoteIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '侧边追问' : 'Side'}</span>
                </Button>
              </>
            ) : null}

            {message.entryId !== null ? (
              <Button
                aria-label={zh ? '从此条回复创建新分支' : 'Fork conversation from this reply'}
                className="h-6 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                data-testid="assistant-fork-turn"
                disabled={isRunning || forkPending}
                onClick={() => onForkAtEntry(message.entryId!)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <GitForkIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '分支' : 'Fork'}</span>
              </Button>
            ) : null}

            {message.modelCallId ? (
              <Button
                aria-label={zh ? '查看本次回复的上下文快照' : 'Inspect context for this reply'}
                className="h-6 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground tabular-nums"
                data-testid="assistant-inspect-call"
                onClick={() => onInspectCall(message.modelCallId ?? null)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <LayersIcon aria-hidden="true" className="size-3" />
                <span>
                  {message.usage
                    ? `${formatTokenCount(message.usage.promptTokens)} tok`
                    : (zh ? '上下文' : 'Context')}
                </span>
              </Button>
            ) : null}

            {isLatestAssistant && canRetry ? (
              <Button
                aria-label={zh ? '重试最新问题' : 'Retry latest'}
                className="h-6 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                disabled={retryPending}
                onClick={onRetry}
                size="xs"
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '重试' : 'Retry'}</span>
              </Button>
            ) : null}
          </div>

          {telemetryParts.length > 0 ? (
            <span
              className="text-[0.6875rem] text-muted-foreground tabular-nums"
              data-testid="assistant-turn-telemetry"
            >
              {telemetryParts.join(' · ')}
            </span>
          ) : null}
        </div>
      ) : null}
    </article>
  )
}

/**
 * Floating turn quick-navigator capsule (`turn-nav`) for multi-turn conversations.
 * Click any turn to scroll smoothly into view and briefly highlight the landed turn.
 */
export function AssistantTurnNav({
  turns,
  onJumpToTurn,
  zh,
}: {
  turns: ReadonlyArray<{ id: string; index: number; preview: string }>
  onJumpToTurn: (turnId: string) => void
  zh: boolean
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const ux = useAssistantUxPreferences()
  if (!ux.showTurnNav || turns.length < 2) return null

  return (
    <div className="cm-turn-nav-anchor" data-testid="assistant-turn-nav">
      <Popover onOpenChange={setOpen} open={open}>
        <PopoverTrigger
          render={(
            <Button
              aria-label={zh ? `对话轮次快速导航（共 ${turns.length} 轮）` : `Jump across ${turns.length} turns`}
              className="h-7 gap-1.5 rounded-full border border-border bg-card/95 px-2.5 text-xs text-muted-foreground shadow-xs backdrop-blur-xs hover:text-foreground"
              data-testid="assistant-turn-nav-trigger"
              size="xs"
              type="button"
              variant="outline"
            />
          )}
        >
          <ListTreeIcon aria-hidden="true" className="size-3.5 text-info" />
          <span className="tabular-nums">{zh ? `${turns.length} 轮` : `${turns.length} turns`}</span>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="w-72 p-0"
          data-testid="assistant-turn-nav-popover"
          side="bottom"
          sideOffset={6}
        >
          <div className="border-b border-border px-3 py-2">
            <PopoverTitle className="text-xs font-semibold">
              {zh ? '对话轮次快速导航' : 'Conversation turn navigator'}
            </PopoverTitle>
          </div>
          <div className="cm-assistant-scroll max-h-64 space-y-0.5 overflow-y-auto p-1.5">
            {turns.map(turn => (
              <Button
                className="h-auto w-full items-start justify-start gap-2 px-2 py-1.5 text-left text-xs font-normal"
                data-testid={`assistant-turn-nav-item-${turn.index}`}
                key={turn.id}
                onClick={() => {
                  onJumpToTurn(turn.id)
                  setOpen(false)
                }}
                size="xs"
                type="button"
                variant="ghost"
              >
                <span className="mt-0.5 shrink-0 font-mono text-[0.6875rem] text-info tabular-nums">
                  #{turn.index}
                </span>
                <span className="line-clamp-2 text-foreground">{turn.preview}</span>
              </Button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
