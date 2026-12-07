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
import { formatFileSize } from '@clinmesh/ui/components/file-input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  DownloadIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GitForkIcon,
  ImageIcon,
  LayersIcon,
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
import { useCallback, useEffect, useRef, useState } from 'react'
import { MarkdownRenderer } from './markdown-renderer.tsx'
import { AgentContentRenderer } from './agent-content-renderer.tsx'
import {
  AttachmentLightboxDialog,
  type LightboxImageTarget,
} from './attachment-lightbox-dialog.tsx'
import { resolveApiPath } from '../../shell/api-client.ts'
import {
  AssistantWaitingLine,
  type AssistantWaitingPhase,
} from './assistant-waiting-line.tsx'
import { useAssistantUxPreferences } from './assistant-ux-storage.ts'
import { formatTokenCount } from './context-composition-bar.tsx'
import { resolveToolWaitingPhase } from './tool-display-labels.ts'

export function extractMessagePlainText(message: AgentSessionMessage): string {
  return message.blocks
    .filter((block): block is Extract<AgentContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Resolves the prior durable entry id and 1-based user turn index for editing
 * and branching from a user turn, shared by both `/chat` and the clinical drawer.
 */
export function resolveBranchEditPoint(
  messages: readonly AgentSessionMessage[],
  targetMessageId: string,
): { priorEntryId: number | null; turnIndex: number } | null {
  const idx = messages.findIndex(item => item.id === targetMessageId)
  if (idx < 0) return null
  let turnIndex = 0
  for (let i = 0; i <= idx; i += 1) {
    if (messages[i]?.role === 'user') turnIndex += 1
  }
  let priorEntryId: number | null = null
  for (let i = idx - 1; i >= 0; i -= 1) {
    const candidate = messages[i]?.entryId
    if (candidate !== null && candidate !== undefined) {
      priorEntryId = candidate
      break
    }
  }
  return { priorEntryId, turnIndex: Math.max(1, turnIndex) }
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
  onSubmitInlineEdit?: ((message: AgentSessionMessage, nextText: string) => void) | undefined
  onTextSelection?: ((selectedText: string) => void) | undefined
  renderExtensionBlock?: ((block: AgentContentBlock) => React.ReactNode) | undefined
  zh: boolean
}

const USER_COLLAPSE_PX = 320
const USER_COLLAPSE_CHARS = 780
const USER_COLLAPSE_LINES = 10

function isLongUserText(text: string): boolean {
  if (text.length > USER_COLLAPSE_CHARS) return true
  let newlines = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      newlines += 1
      if (newlines >= USER_COLLAPSE_LINES) return true
    }
  }
  return false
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
  onSubmitInlineEdit,
  onTextSelection,
  renderExtensionBlock,
  zh,
}: AssistantTurnViewProps): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const [userExpanded, setUserExpanded] = useState(false)
  const [userExceedsHeight, setUserExceedsHeight] = useState(false)
  const [inlineEditing, setInlineEditing] = useState(false)
  const [inlineDraft, setInlineDraft] = useState('')
  const [lightboxImage, setLightboxImage] = useState<LightboxImageTarget | null>(null)
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({})
  const userBubbleRef = useRef<HTMLDivElement | null>(null)
  const ux = useAssistantUxPreferences()

  const userText = message.role === 'user' ? extractMessagePlainText(message) : ''
  const userAttachments = message.role === 'user'
    ? message.blocks.filter(
        (b): b is Extract<AgentContentBlock, { type: 'attachment' }> => b.type === 'attachment',
      )
    : []
  const heuristicLongUser = message.role === 'user' && isLongUserText(userText)

  useEffect(() => {
    if (message.role !== 'user' || inlineEditing) return
    const el = userBubbleRef.current
    if (!el) return
    const measure = () => {
      if (el.scrollHeight > USER_COLLAPSE_PX) {
        setUserExceedsHeight(true)
      }
    }
    measure()
  }, [inlineEditing, message.role, userText])

  if (message.role === 'system') {
    return <SystemBoundaryView message={message} zh={zh} />
  }

  if (message.role === 'user') {
    const enterClass = isNewlySentUser && ux.messageEnter !== 'off'
      ? (ux.messageEnter === 'flight' ? ' cm-user-enter-flight' : ' cm-user-enter-grow')
      : ''
    const isCollapsible = heuristicLongUser || userExceedsHeight
    const isClamped = isCollapsible && !userExpanded
    const canEdit = onSubmitInlineEdit !== undefined || onEditAndBranch !== undefined

    const startEdit = () => {
      if (onSubmitInlineEdit !== undefined) {
        setInlineDraft(userText)
        setInlineEditing(true)
      } else {
        onEditAndBranch?.(message)
      }
    }

    const submitInline = () => {
      const trimmed = inlineDraft.trim()
      if (trimmed.length === 0 || onSubmitInlineEdit === undefined) return
      setInlineEditing(false)
      onSubmitInlineEdit(message, trimmed)
    }

    return (
      <div
        className={`cm-user-turn-wrap${enterClass}`}
        data-editing={isEditingBranch || inlineEditing ? 'true' : 'false'}
        data-role="user"
        data-testid="assistant-user-turn"
        data-turn-anchor={message.id}
      >
        {inlineEditing ? (
          <div className="cm-user-inline-editor" data-testid="assistant-inline-editor">
            <Textarea
              aria-label={zh ? '原位编辑提问并创建分支' : 'Edit prompt inline to branch'}
              autoFocus
              className="cm-assistant-scroll max-h-48 min-h-16 resize-none border-0 bg-transparent p-0 text-sm leading-relaxed shadow-none focus-visible:border-transparent focus-visible:ring-0"
              data-testid="assistant-inline-editor-input"
              onChange={event => setInlineDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setInlineEditing(false)
                  return
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault()
                  submitInline()
                }
              }}
              value={inlineDraft}
            />
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[0.6875rem] text-muted-foreground">
                {zh ? '发送后从本轮创建新分支' : 'Creates a new branch on save'}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  data-testid="assistant-inline-editor-cancel"
                  onClick={() => setInlineEditing(false)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '取消' : 'Cancel'}
                </Button>
                <Button
                  data-testid="assistant-inline-editor-save"
                  disabled={inlineDraft.trim().length === 0 || isRunning || forkPending}
                  onClick={submitInline}
                  size="xs"
                  type="button"
                  variant="default"
                >
                  {zh ? '保存并分支' : 'Save & branch'}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div
            className={isEditingBranch ? 'cm-user-bubble ring-2 ring-info/60' : 'cm-user-bubble'}
            data-clamped={isClamped ? 'true' : 'false'}
            ref={userBubbleRef}
          >
            {userAttachments.length > 0 ? (
              <div className="mb-2 flex flex-wrap gap-2" data-testid="assistant-user-attachments">
                {userAttachments.map((att) => {
                  const resolvedUrl = resolveApiPath(att.url)
                  const isImage = att.kind === 'image'
                  const showImg = isImage && !brokenImages[att.attachmentId]
                  const downloadUrl = `${resolvedUrl}${resolvedUrl.includes('?') ? '&' : '?'}download=1`
                  const extraMeta = att.pageCount !== undefined
                    ? (zh ? `${att.pageCount} 页` : `${att.pageCount}p`)
                    : att.rowCount !== undefined
                      ? (zh ? `${att.rowCount} 行` : `${att.rowCount} rows`)
                      : null
                  if (showImg) {
                    return (
                      <Button
                        aria-label={zh ? `放大查看图片 ${att.name}` : `View image ${att.name}`}
                        className="group/thumb relative h-auto overflow-hidden rounded-lg border border-border/70 bg-background/60 p-0"
                        data-testid={`assistant-user-image-${att.attachmentId}`}
                        key={att.attachmentId}
                        onClick={() => setLightboxImage({
                          name: att.name,
                          url: resolvedUrl,
                          sizeBytes: att.sizeBytes,
                          width: att.width,
                          height: att.height,
                        })}
                        type="button"
                        variant="ghost"
                      >
                        <img
                          alt={att.name}
                          className="max-h-40 max-w-52 object-cover transition-transform group-hover/thumb:scale-[1.02]"
                          decoding="async"
                          loading="lazy"
                          onError={() => setBrokenImages(prev => ({ ...prev, [att.attachmentId]: true }))}
                          src={resolvedUrl}
                        />
                      </Button>
                    )
                  }
                  return (
                    <div
                      className="inline-flex max-w-full items-center gap-2 rounded-lg border border-border/80 bg-background/80 px-2.5 py-1.5 text-xs text-foreground"
                      data-testid={`assistant-user-file-${att.attachmentId}`}
                      key={att.attachmentId}
                    >
                      {isImage ? (
                        <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                      ) : att.kind === 'table' ? (
                        <FileSpreadsheetIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                      ) : (
                        <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-medium leading-tight">{att.name}</div>
                        <div className="flex items-center gap-1 text-[0.65rem] text-muted-foreground tabular-nums">
                          <span>{formatFileSize(att.sizeBytes)}</span>
                          {extraMeta !== null ? <span>· {extraMeta}</span> : null}
                          {att.truncated ? <span>· {zh ? '已节选' : 'Truncated'}</span> : null}
                        </div>
                      </div>
                      <Button
                        aria-label={zh ? `下载附件 ${att.name}` : `Download ${att.name}`}
                        className="size-6 shrink-0 p-0 text-muted-foreground hover:text-foreground"
                        render={<a download={att.name} href={downloadUrl} />}
                        size="icon-xs"
                        variant="ghost"
                      >
                        <DownloadIcon aria-hidden="true" className="size-3" />
                      </Button>
                    </div>
                  )
                })}
              </div>
            ) : null}
            {userText.length > 0 ? (
              <p className="whitespace-pre-wrap break-words">{userText}</p>
            ) : null}
            {isClamped ? (
              <div className="cm-user-bubble-fade">
                <Button
                  aria-expanded={false}
                  className="h-6 gap-1 rounded-full bg-card/95 px-2 text-[0.6875rem] shadow-2xs"
                  data-testid="assistant-user-expand-toggle"
                  onClick={() => setUserExpanded(true)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <ChevronDownIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '展开全文' : 'Show more'}</span>
                </Button>
              </div>
            ) : null}
          </div>
        )}

        {!inlineEditing && (canEdit || (isCollapsible && userExpanded)) ? (
          <div className="cm-user-turn-actions">
            {isCollapsible && userExpanded ? (
              <Button
                aria-expanded={true}
                className="h-5 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                data-testid="assistant-user-expand-toggle"
                onClick={() => setUserExpanded(false)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <ChevronUpIcon aria-hidden="true" className="size-2.5" />
                <span>{zh ? '收起' : 'Collapse'}</span>
              </Button>
            ) : null}
            {canEdit ? (
              isEditingBranch ? (
                <Badge className="px-1.5 py-0 text-[0.625rem]" variant="secondary">
                  {zh ? '正在编辑以分支' : 'Editing for branch'}
                </Badge>
              ) : (
                <Button
                  aria-label={zh ? '从这条提问编辑并创建新分支' : 'Edit and branch from this prompt'}
                  className="h-5 gap-1 px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                  data-testid="assistant-edit-branch-btn"
                  disabled={isRunning || forkPending}
                  onClick={startEdit}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <PencilIcon aria-hidden="true" className="size-2.5" />
                  <span>{zh ? '编辑并分支' : 'Edit & branch'}</span>
                </Button>
              )
            ) : null}
          </div>
        ) : null}
        <AttachmentLightboxDialog
          image={lightboxImage}
          onClose={() => setLightboxImage(null)}
          zh={zh}
        />
      </div>
    )
  }

  const plainMarkdown = extractMessagePlainText(message)
  const lastMeaningfulBlock = [...message.blocks]
    .reverse()
    .find(b => b.type !== 'text' || b.text.trim().length > 0)
  const isStreamingProse = lastMeaningfulBlock?.type === 'text'
  const runningTool = [...message.blocks]
    .reverse()
    .find(
      (b): b is Extract<AgentContentBlock, { type: 'tool-call' }> =>
        b.type === 'tool-call' && (b.status === 'running' || b.status === 'pending'),
    )
  const latestThinkingBlock = [...message.blocks]
    .reverse()
    .find((b): b is Extract<AgentContentBlock, { type: 'thinking' }> => b.type === 'thinking')
  const showWaitingLine = message.streaming && !isStreamingProse
  // WorkProcessBlock already renders the concrete active tool display name in its trigger header,
  // so AssistantWaitingLine owns the high-level live phase/status ticker without duplicating text.
  const waitingState: { phase: AssistantWaitingPhase; label: string | undefined } = (() => {
    if (runningTool !== undefined) {
      return { phase: resolveToolWaitingPhase(runningTool.name), label: undefined }
    }
    switch (lastMeaningfulBlock?.type) {
      case 'thinking':
        return { phase: 'thinking', label: undefined }
      case 'widget':
      case 'artifact':
      case 'open-artifact':
        return {
          phase: 'thinking',
          label: zh ? '正在整理最终临床结论…' : 'Composing final clinical summary…',
        }
      case 'tool-call':
        return {
          phase: 'connecting',
          label: zh ? '正在综合工具结果并组织回复…' : 'Synthesizing tool results…',
        }
      default:
        return { phase: 'connecting', label: undefined }
    }
  })()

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
      {message.streaming && message.model ? (
        <div className="flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground" role="status">
          <span aria-hidden="true" className="cm-assistant-running-dot" data-indicator={ux.ongoingIndicator} />
          <span className="truncate font-mono">{message.model}</span>
        </div>
      ) : null}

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

      {showWaitingLine ? (
        <div data-cm-counter-pin="true">
          <AssistantWaitingLine
            detailLabel={waitingState.label}
            phase={waitingState.phase}
            startedAtIso={message.createdAt}
            thinkingText={showLiveThinking ? latestThinkingBlock?.thinking : undefined}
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

            {message.model ? (
              <span className="ml-1 truncate font-mono text-[0.625rem] text-muted-foreground/80">
                {message.model}
              </span>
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
 * Edge tick-rail conversation turn navigator (`turn-nav`):
 * - Minimalist 22px-pitch tick marks along the trailing edge
 * - Expands in place on hover/focus/click into an aligned 288px card
 * - Supports vertical pointer scrubbing along the tick lane and Alt+Up/Down keyboard jumps
 */
export function AssistantTurnNav({
  turns,
  activeTurnId,
  onJumpToTurn,
  zh,
}: {
  turns: ReadonlyArray<{ id: string; index: number; preview: string }>
  activeTurnId?: string | null | undefined
  onJumpToTurn: (turnId: string) => void
  zh: boolean
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [currentTurnId, setCurrentTurnId] = useState<string | null>(activeTurnId ?? turns[turns.length - 1]?.id ?? null)
  const [scrubIndex, setScrubIndex] = useState<number | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const ux = useAssistantUxPreferences()

  const resolvedCurrentId = activeTurnId ?? currentTurnId ?? turns[turns.length - 1]?.id ?? null

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const openPopover = useCallback(() => {
    clearCloseTimer()
    setOpen(true)
  }, [clearCloseTimer])

  const scheduleClosePopover = useCallback(() => {
    clearCloseTimer()
    if (typeof window === 'undefined') {
      setOpen(false)
      setScrubIndex(null)
      return
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setOpen(false)
      setScrubIndex(null)
    }, 160)
  }, [clearCloseTimer])

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

  useEffect(() => {
    if (activeTurnId) setCurrentTurnId(activeTurnId)
  }, [activeTurnId])

  // Escape & outside-click dismissal with focus restoration back to the rail trigger
  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        clearCloseTimer()
        setOpen(false)
        setScrubIndex(null)
        triggerRef.current?.focus()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && wrapRef.current && !wrapRef.current.contains(target)) {
        clearCloseTimer()
        setOpen(false)
        setScrubIndex(null)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [clearCloseTimer, open])

  const jumpByOffset = useCallback((delta: number) => {
    if (turns.length < 2) return
    const idx = Math.max(0, turns.findIndex(t => t.id === resolvedCurrentId))
    const nextIdx = Math.min(turns.length - 1, Math.max(0, idx + delta))
    const target = turns[nextIdx]
    if (!target) return
    setCurrentTurnId(target.id)
    onJumpToTurn(target.id)
  }, [onJumpToTurn, resolvedCurrentId, turns])

  // Global Alt+ArrowUp / Alt+ArrowDown turn stepping (safe, non-writing shortcut)
  useEffect(() => {
    if (!ux.showTurnNav || turns.length < 2 || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        jumpByOffset(-1)
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        jumpByOffset(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [jumpByOffset, turns.length, ux.showTurnNav])

  if (!ux.showTurnNav || turns.length < 2) return null

  const visibleTicks = turns.slice(-10)

  const handleScrubPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.height <= 0) return
    const ratio = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    const targetIdx = Math.min(turns.length - 1, Math.floor(ratio * turns.length))
    setScrubIndex(targetIdx)
    const list = listRef.current
    if (list && list.scrollHeight > list.clientHeight) {
      list.scrollTop = ratio * (list.scrollHeight - list.clientHeight)
    }
  }

  return (
    <div
      className="cm-turn-rail-wrap"
      data-testid="assistant-turn-nav"
      onMouseEnter={openPopover}
      onMouseLeave={scheduleClosePopover}
      onPointerEnter={openPopover}
      ref={wrapRef}
    >
      <Button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={zh ? `对话轮次快速导航（共 ${turns.length} 轮，Alt+↑/↓ 切换）` : `Jump across ${turns.length} turns (Alt+Up/Down)`}
        className="cm-turn-rail-trigger h-auto border-0 p-1 shadow-none hover:bg-transparent"
        data-testid="assistant-turn-nav-trigger"
        onClick={() => {
          clearCloseTimer()
          setOpen(prev => !prev)
        }}
        ref={triggerRef}
        size="xs"
        type="button"
        variant="ghost"
      >
        {visibleTicks.map((turn) => {
          const isCurrent = turn.id === resolvedCurrentId
          return (
            <span
              className="cm-turn-rail-tick-row"
              data-current={isCurrent ? 'true' : undefined}
              key={turn.id}
            >
              <span aria-hidden="true" className="cm-turn-rail-dash" />
            </span>
          )
        })}
      </Button>

      {open ? (
        <div
          aria-label={zh ? '对话轮次快速导航' : 'Conversation turn navigator'}
          className="cm-turn-rail-card"
          data-testid="assistant-turn-nav-popover"
          onMouseEnter={openPopover}
          role="dialog"
        >
          <div className="flex items-center justify-between border-b border-border/60 px-2 pb-1.5 text-[0.6875rem] text-muted-foreground">
            <span className="font-medium text-foreground">
              {zh ? `对话轮次（${turns.length}）` : `Turns (${turns.length})`}
            </span>
            <span className="font-mono text-[0.625rem]">Alt+↑/↓</span>
          </div>
          <div className="flex min-h-0 flex-1 items-stretch pt-1">
            <div
              className="cm-assistant-scroll flex min-w-0 flex-1 flex-col gap-0.5 overflow-y-auto"
              ref={listRef}
            >
              {turns.map((turn, idx) => {
                const isCurrent = turn.id === resolvedCurrentId
                const isScrubbed = scrubIndex === idx
                return (
                  <Button
                    className="cm-turn-rail-row h-6 justify-between px-2 font-normal"
                    data-current={isCurrent ? 'true' : undefined}
                    data-hovered={isScrubbed ? 'true' : undefined}
                    data-testid={`assistant-turn-nav-item-${turn.index}`}
                    key={turn.id}
                    onClick={() => {
                      setCurrentTurnId(turn.id)
                      onJumpToTurn(turn.id)
                      setOpen(false)
                    }}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span className="mr-1.5 font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                        {turn.index}.
                      </span>
                      {turn.preview}
                    </span>
                    <span aria-hidden="true" className="cm-turn-rail-dash shrink-0" />
                  </Button>
                )
              })}
            </div>
            {/* Scrub lane along trailing edge so sweeping vertically scrubs through long turn lists */}
            <div
              aria-hidden="true"
              className="w-3 shrink-0 cursor-ns-resize"
              onPointerMove={handleScrubPointerMove}
            />
          </div>
        </div>
      ) : null}
    </div>
  )
}
