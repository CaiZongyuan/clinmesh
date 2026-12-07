import {
  AGENT_ATTACHMENT_ACCEPT,
  AGENT_ATTACHMENT_LIMITS,
  type AgentQueuedInput,
  type ClinicalEntityMention,
  type LlmProviderCatalogResponse,
  type ModelCallSummary,
} from '@clinmesh/contracts/agent-sessions'
import type { GenUiMode } from '@clinmesh/contracts/openui'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import {
  FileInput,
  FileInputDropzone,
  FileInputTrigger,
  formatFileSize,
  type FileRejection,
} from '@clinmesh/ui/components/file-input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import {
  AlertTriangleIcon,
  ArrowUpIcon,
  AtSignIcon,
  BookMarkedIcon,
  CornerDownRightIcon,
  DownloadIcon,
  FileCode2Icon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GitForkIcon,
  ImageIcon,
  LayersIcon,
  LoaderCircleIcon,
  MessageSquareQuoteIcon,
  Minimize2Icon,
  PaperclipIcon,
  RotateCcwIcon,
  SendHorizontalIcon,
  SquareIcon,
  Undo2Icon,
  UploadCloudIcon,
  XIcon,
} from 'lucide-react'
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import {
  AssistantDictationBanner,
  AssistantVoiceDictateButton,
  useAssistantDictation,
} from '../voice/index.ts'
import { AssistantModelPicker } from './assistant-model-picker.tsx'
import { AssistantThinkingPicker } from './assistant-thinking-picker.tsx'
import {
  AttachmentLightboxDialog,
  type LightboxImageTarget,
} from './attachment-lightbox-dialog.tsx'
import { ContextOccupancyRing } from './context-occupancy-ring.tsx'
import type { DraftChatAttachment } from './use-chat-attachments.ts'

export type ComposerSendMode = 'reject' | 'steer' | 'followUp'

interface SlashCommandDef {
  command: '/context' | '/compact' | '/reset' | '/side' | '/instructions' | '/export'
  zhDesc: string
  enDesc: string
}

const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    command: '/context',
    zhDesc: '打开上下文检查器（窗口占比与逐次调用明细）',
    enDesc: 'Open Context Inspector (window usage & call snapshots)',
  },
  {
    command: '/compact',
    zhDesc: '立即手动压缩早期对话上下文（默认已开启自动压缩）',
    enDesc: 'Manually compact earlier turns (auto-compact is on by default)',
  },
  {
    command: '/reset',
    zhDesc: '重置当前上下文窗口并保留历史分隔线',
    enDesc: 'Reset active context window with a fresh boundary',
  },
  {
    command: '/side',
    zhDesc: '打开侧边轻追问（不污染主对话上下文，可后接问题）',
    enDesc: 'Open ephemeral Side Chat without polluting main context',
  },
  {
    command: '/instructions',
    zhDesc: '编辑当前会话临床指令与医生长期偏好记忆',
    enDesc: 'Edit session clinical instructions & clinician memory',
  },
  {
    command: '/export',
    zhDesc: '导出当前会话为 Markdown 临床交接草稿并复制',
    enDesc: 'Export session as Markdown clinical handoff & copy',
  },
] as const

function renderSlashIcon(command: SlashCommandDef['command']) {
  switch (command) {
    case '/context':
      return <LayersIcon aria-hidden="true" className="size-3.5 text-info" />
    case '/compact':
      return <Minimize2Icon aria-hidden="true" className="size-3.5 text-warning" />
    case '/reset':
      return <RotateCcwIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
    case '/side':
      return <MessageSquareQuoteIcon aria-hidden="true" className="size-3.5 text-info" />
    case '/instructions':
      return <BookMarkedIcon aria-hidden="true" className="size-3.5 text-foreground" />
    case '/export':
      return <DownloadIcon aria-hidden="true" className="size-3.5 text-success" />
  }
}

export interface AssistantComposerProps {
  value: string
  onChange: (value: string) => void
  onSend: (mode?: ComposerSendMode) => void
  onStop: () => void
  onOpenContextInspector: () => void
  onCompact: () => void
  onReset: () => void
  onOpenSideChat: (initialQuestion?: string) => void
  onOpenInstructions: () => void
  onExport: () => void
  contextInspectorOpen: boolean
  latestContextCall?: ModelCallSummary | null | undefined
  catalog: LlmProviderCatalogResponse | undefined
  catalogFetching: boolean
  onRefreshCatalog: () => void
  queuedInputs: readonly AgentQueuedInput[]
  onRecallQueuedInput: (submissionId: number) => void
  recallPending: boolean
  quotedText: string | null
  onClearQuote: () => void
  pendingBranchEdit?: { turnIndex: number } | null
  onCancelBranchEdit?: () => void
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  clinicalEntities: readonly ClinicalEntityMention[]
  attachedEntities: readonly ClinicalEntityMention[]
  onAttachEntity: (entity: ClinicalEntityMention) => void
  onRemoveEntity: (entityId: string) => void
  attachments?: readonly DraftChatAttachment[] | undefined
  attachmentError?: string | null | undefined
  onClearAttachmentError?: (() => void) | undefined
  onAddFiles?: ((files: readonly File[]) => void) | undefined
  onRejectFiles?: ((rejections: readonly FileRejection[]) => void) | undefined
  onRemoveAttachment?: ((localId: string) => void) | undefined
  selectedModelSupportsImages?: boolean | undefined
  focusedArtifact?: {
    artifactId: string
    versionId: string
    title: string
    revision?: number | undefined
  } | null | undefined
  onClearFocusedArtifact?: (() => void) | undefined
  presentationEnabled?: boolean | undefined
  onTogglePresentation?: ((enabled: boolean) => void) | undefined
  presentationToggleDisabled?: boolean | undefined
  genUiMode?: GenUiMode | undefined
  onChangeGenUiMode?: ((mode: GenUiMode) => void) | undefined
  isRunning: boolean
  sendPending: boolean
  stopPending: boolean
  variant?: 'inline' | 'hero' | undefined
  heroFooter?: ReactNode | undefined
  zh: boolean
}

/**
 * Claude Desktop-style cohesive rounded composer with:
 * - Inline click-to-switch Model Picker & Thinking Effort/Mode Picker
 * - Slash commands (/context, /compact, /reset, /side, /instructions, /export)
 * - `@` clinician-visible clinical entity mention autocomplete & removable chips
 * - Selected-text quote chip
 * - Always-enabled textarea while streaming with Steer & Follow-Up Queue bar
 * - Circular ContextOccupancyRing and IME-safe Enter submission
 */
export function AssistantComposer({
  value,
  onChange,
  onSend,
  onStop,
  onOpenContextInspector,
  onCompact,
  onReset,
  onOpenSideChat,
  onOpenInstructions,
  onExport,
  contextInspectorOpen,
  latestContextCall,
  catalog,
  catalogFetching,
  onRefreshCatalog,
  queuedInputs,
  onRecallQueuedInput,
  recallPending,
  quotedText,
  onClearQuote,
  pendingBranchEdit = null,
  onCancelBranchEdit,
  textareaRef,
  clinicalEntities,
  attachedEntities,
  onAttachEntity,
  onRemoveEntity,
  attachments = [],
  attachmentError = null,
  onClearAttachmentError,
  onAddFiles,
  onRejectFiles,
  onRemoveAttachment,
  selectedModelSupportsImages = true,
  focusedArtifact = null,
  onClearFocusedArtifact,
  presentationEnabled,
  onTogglePresentation,
  presentationToggleDisabled = false,
  genUiMode,
  onChangeGenUiMode,
  isRunning,
  sendPending,
  stopPending,
  variant = 'inline',
  heroFooter,
  zh,
}: AssistantComposerProps): React.JSX.Element {
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const [lightboxImage, setLightboxImage] = useState<LightboxImageTarget | null>(null)
  const [visionWarningDismissed, setVisionWarningDismissed] = useState(false)
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({})
  const localTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const latestValueRef = useRef(value)
  latestValueRef.current = value
  const isHero = variant === 'hero'
  const attachmentsEnabled = onAddFiles !== undefined
  const hasUploadingAttachments = attachments.some(item => item.status === 'uploading')
  const readyAttachmentsCount = attachments.filter(item => item.status === 'ready').length
  const hasStagedImages = attachments.some(item => item.isImage && item.status !== 'error')

  useEffect(() => {
    if (!hasStagedImages) {
      setVisionWarningDismissed(false)
    }
  }, [hasStagedImages])

  const assignTextareaRef = (node: HTMLTextAreaElement | null) => {
    localTextareaRef.current = node
    if (textareaRef) {
      ;(textareaRef as { current: HTMLTextAreaElement | null }).current = node
    }
  }

  // Auto-size inline textarea smoothly from single-line up to max-height without jitter
  useEffect(() => {
    const el = localTextareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const minH = isHero ? 80 : 38
    const maxH = isHero ? 180 : 148
    el.style.height = `${Math.min(maxH, Math.max(minH, el.scrollHeight))}px`
  }, [isHero, value])
  const dictation = useAssistantDictation({
    zh,
    disabled: sendPending,
    onAppendTranscript: (transcript) => {
      const cleaned = transcript.trim()
      if (cleaned.length === 0) return
      const current = latestValueRef.current
      const separator = current.length === 0 || /\s$/.test(current) ? '' : ' '
      onChange(`${current}${separator}${cleaned}`)
    },
  })
  const trimmed = value.trim()

  const matchedSlashCommands = useMemo(() => {
    if (!trimmed.startsWith('/') || trimmed.includes('\n')) return []
    const firstToken = trimmed.split(/\s+/)[0]?.toLowerCase() ?? ''
    if (firstToken.length === 0) return []
    return SLASH_COMMANDS.filter(item => item.command.startsWith(firstToken))
  }, [trimmed])

  const trailingMentionMatch = useMemo(() => {
    if (clinicalEntities.length === 0) return null
    const match = /(?:^|\s)@([^\s@]*)$/.exec(value)
    return match ? (match[1] ?? '') : null
  }, [clinicalEntities.length, value])

  const availableMentionEntities = useMemo(() => {
    if (clinicalEntities.length === 0) return []
    const attachedIds = new Set(attachedEntities.map(item => item.id))
    const query = (trailingMentionMatch ?? '').trim().toLowerCase()
    return clinicalEntities.filter((entity) => {
      if (attachedIds.has(entity.id)) return false
      if (query.length === 0) return true
      return entity.label.toLowerCase().includes(query)
        || entity.summary.toLowerCase().includes(query)
        || entity.kind.toLowerCase().includes(query)
    })
  }, [attachedEntities, clinicalEntities, trailingMentionMatch])

  const showMentionMenu = (trailingMentionMatch !== null || mentionPickerOpen) && availableMentionEntities.length > 0

  const canSend = !hasUploadingAttachments && (
    trimmed.length > 0
    || attachedEntities.length > 0
    || readyAttachmentsCount > 0
    || (quotedText !== null && quotedText.trim().length > 0)
  )

  const runSlashCommand = (command: SlashCommandDef['command'], rawInput?: string) => {
    onChange('')
    setMentionPickerOpen(false)
    switch (command) {
      case '/context':
        onOpenContextInspector()
        return
      case '/compact':
        onCompact()
        return
      case '/reset':
        onReset()
        return
      case '/side': {
        const rest = rawInput ? rawInput.replace(/^\/side\s*/i, '').trim() : ''
        onOpenSideChat(rest.length > 0 ? rest : undefined)
        return
      }
      case '/instructions':
        onOpenInstructions()
        return
      case '/export':
        onExport()
    }
  }

  const handleSubmitIntent = (explicitMode?: ComposerSendMode) => {
    if (trimmed.startsWith('/') && !trimmed.includes('\n')) {
      const firstToken = trimmed.split(/\s+/)[0]?.toLowerCase() ?? ''
      const exact = SLASH_COMMANDS.find(item => item.command === firstToken)
      if (exact !== undefined) {
        runSlashCommand(exact.command, trimmed)
        return
      }
      if (matchedSlashCommands.length === 1 && trimmed === firstToken) {
        runSlashCommand(matchedSlashCommands[0]!.command, trimmed)
        return
      }
    }
    if (!canSend || sendPending) return
    setMentionPickerOpen(false)
    const mode: ComposerSendMode = explicitMode ?? (isRunning ? 'followUp' : 'reject')
    onSend(mode)
  }

  const handleSelectMention = (entity: ClinicalEntityMention) => {
    if (trailingMentionMatch !== null) {
      const stripped = value.replace(/(^|\s)@[^\s@]*$/, '$1')
      onChange(stripped)
    }
    onAttachEntity(entity)
    setMentionPickerOpen(false)
  }

  return (
    <form
      className="space-y-1.5"
      onSubmit={(event) => {
        event.preventDefault()
        handleSubmitIntent()
      }}
    >
      {/* Deferred Edit & Branch indicator (never persists a fork until the user sends) */}
      {pendingBranchEdit !== null ? (
        <div
          className="flex items-center justify-between gap-2 rounded-lg border border-info/40 bg-info/10 px-2.5 py-1.5 text-xs"
          data-testid="assistant-branch-edit-banner"
          role="status"
        >
          <div className="flex min-w-0 items-center gap-1.5 text-foreground">
            <GitForkIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
            <span className="truncate">
              {zh
                ? `正在编辑第 ${pendingBranchEdit.turnIndex} 轮提问，发送后将从此处创建新分支`
                : `Editing turn #${pendingBranchEdit.turnIndex} — sending will create a new branch`}
            </span>
          </div>
          {onCancelBranchEdit !== undefined ? (
            <Button
              aria-label={zh ? '取消编辑并分支' : 'Cancel edit and branch'}
              className="h-5 shrink-0 px-1.5 text-[0.6875rem]"
              data-testid="assistant-branch-edit-cancel"
              onClick={onCancelBranchEdit}
              size="xs"
              type="button"
              variant="ghost"
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Queued Steer / Follow-Up inputs while streaming */}
      {queuedInputs.length > 0 ? (
        <div
          className="space-y-1 rounded-lg border border-border bg-muted/40 p-2"
          data-testid="assistant-queued-bar"
        >
          <div className="flex items-center justify-between text-[0.6875rem] text-muted-foreground">
            <span>{zh ? `待发送队列（${queuedInputs.length}）` : `Queued messages (${queuedInputs.length})`}</span>
          </div>
          {queuedInputs.map(item => (
            <div
              className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background px-2 py-1 text-xs"
              data-testid={`assistant-queued-item-${item.submissionId}`}
              key={item.submissionId}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <Badge className="shrink-0 px-1.5 py-0 text-[0.625rem]" variant={item.mode === 'steer' ? 'default' : 'secondary'}>
                  {item.mode === 'steer'
                    ? (zh ? '引导' : 'Steer')
                    : (zh ? '排队' : 'Queue')}
                </Badge>
                <span className="truncate text-foreground">{item.content}</span>
              </div>
              <Button
                aria-label={zh ? `撤回并编辑排队消息：${item.content.slice(0, 24)}` : 'Recall and edit queued message'}
                className="h-5 shrink-0 gap-1 px-1.5 text-[0.6875rem]"
                data-testid="assistant-queued-recall"
                disabled={recallPending}
                onClick={() => onRecallQueuedInput(item.submissionId)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <Undo2Icon aria-hidden="true" className="size-3" />
                <span>{zh ? '撤回' : 'Recall'}</span>
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      {/* Slash Command Picker */}
      {matchedSlashCommands.length > 0 ? (
        <div
          className="flex flex-col gap-0.5 rounded-lg border border-border bg-popover p-1.5 text-xs shadow-xs"
          data-testid="assistant-slash-hint"
        >
          {matchedSlashCommands.map(item => (
            <Button
              aria-label={zh ? `执行 ${item.command}：${item.zhDesc}` : `Run ${item.command}: ${item.enDesc}`}
              className="h-7 w-full justify-start gap-2 px-2 text-xs"
              data-testid={`assistant-slash-${item.command.slice(1)}`}
              key={item.command}
              onClick={() => runSlashCommand(item.command, trimmed)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {renderSlashIcon(item.command)}
              <code className="shrink-0 font-mono font-semibold text-foreground">{item.command}</code>
              <span className="truncate text-muted-foreground">
                {zh ? item.zhDesc : item.enDesc}
              </span>
            </Button>
          ))}
        </div>
      ) : null}

      {/* @ Clinical Entity Mention Menu */}
      {showMentionMenu ? (
        <div
          className="cm-assistant-scroll max-h-44 space-y-0.5 overflow-y-auto rounded-lg border border-border bg-popover p-1.5 text-xs shadow-xs"
          data-testid="assistant-mention-menu"
        >
          <div className="flex items-center justify-between px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground">
            <span>{zh ? '引用当前接诊的医生可见临床数据 (@)' : 'Attach clinician-visible data (@)'}</span>
            <Button
              aria-label={zh ? '关闭临床引用列表' : 'Close clinical mention menu'}
              onClick={() => setMentionPickerOpen(false)}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <XIcon aria-hidden="true" />
            </Button>
          </div>
          {availableMentionEntities.map(entity => (
            <Button
              aria-label={zh ? `引用临床数据：${entity.label}` : `Attach clinical entity: ${entity.label}`}
              className="h-auto w-full flex-col items-start gap-0.5 px-2 py-1.5 text-left"
              data-testid={`assistant-mention-option-${entity.id}`}
              key={entity.id}
              onClick={() => handleSelectMention(entity)}
              size="xs"
              type="button"
              variant="ghost"
            >
              <span className="flex w-full items-center gap-1.5">
                <AtSignIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
                <span className="truncate font-medium text-foreground">{entity.label}</span>
              </span>
              {entity.summary.length > 0 ? (
                <span className="w-full truncate pl-4 text-[0.6875rem] text-muted-foreground">
                  {entity.summary}
                </span>
              ) : null}
            </Button>
          ))}
        </div>
      ) : null}

      {/* Voice Dictation Live Preview / Error Banner */}
      <AssistantDictationBanner
        error={dictation.error}
        interimText={dictation.interimText}
        isListening={dictation.isListening}
        level={dictation.level}
        needsBailianConfig={dictation.needsBailianConfig}
        onDismissError={dictation.clearError}
        onStop={dictation.stop}
        zh={zh}
      />

      {/* Attachment Error Banner */}
      {attachmentError !== null ? (
        <Alert className="py-1.5" data-testid="assistant-attachment-error" variant="destructive">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
          <AlertDescription className="flex items-center justify-between gap-2 text-xs">
            <span>{attachmentError}</span>
            {onClearAttachmentError !== undefined ? (
              <Button
                aria-label={zh ? '关闭附件错误提示' : 'Dismiss attachment error'}
                className="size-5 shrink-0 p-0"
                onClick={onClearAttachmentError}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <XIcon aria-hidden="true" className="size-3" />
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Non-Vision Model Warning Banner (borrowed from pi-web, non-blocking) */}
      {hasStagedImages && !selectedModelSupportsImages && !visionWarningDismissed ? (
        <Alert className="border-warning/50 bg-warning/10 py-1.5" data-testid="assistant-non-vision-warning">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 text-warning" />
          <AlertDescription className="flex items-center justify-between gap-2 text-xs text-foreground">
            <span>
              {zh
                ? '当前所选模型可能不支持图像视觉输入，发送时将仅保留图片元数据。建议切换至支持视觉的多模态模型。'
                : 'The selected model may not support image inputs; image pixels will be omitted on send.'}
            </span>
            <Button
              aria-label={zh ? '忽略模型视觉提示' : 'Dismiss non-vision warning'}
              className="size-5 shrink-0 p-0"
              onClick={() => setVisionWarningDismissed(true)}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <XIcon aria-hidden="true" className="size-3" />
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Main Composer Frame (wrapped in @clinmesh/ui FileInput for picker + drag-drop + clipboard paste) */}
      <FileInput
        accept={AGENT_ATTACHMENT_ACCEPT}
        disabled={!attachmentsEnabled || sendPending}
        maxFiles={AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage}
        maxSize={AGENT_ATTACHMENT_LIMITS.maxDocumentBytes}
        multiple
        onReject={(rejections) => {
          onRejectFiles?.(rejections)
        }}
        onValueChange={(nextFiles) => {
          if (nextFiles.length > 0) {
            onAddFiles?.(nextFiles)
          }
        }}
        value={[]}
      >
      <FileInputDropzone
        className="group/dropzone relative"
        pasteTarget={() => localTextareaRef.current}
        target="element"
      >
      <div className="cm-composer-stack" data-composer-variant={variant}>
      <div
        className="@container cm-composer-card relative flex flex-col"
        data-composer-card=""
        data-composer-variant={variant}
        data-draft-empty={canSend ? 'false' : 'true'}
      >
        {/* Full-composer pointer-events-none drag-and-drop overlay (pi-web pattern) */}
        {attachmentsEnabled ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-20 hidden flex-col items-center justify-center gap-1.5 rounded-[inherit] border-2 border-dashed border-info bg-background/90 text-xs font-medium text-info backdrop-blur-[2px] group-data-[dragging]/dropzone:flex group-data-[drag-reject]/dropzone:border-destructive group-data-[drag-reject]/dropzone:text-destructive"
            data-testid="assistant-composer-drop-overlay"
          >
            <UploadCloudIcon aria-hidden="true" className="size-5" />
            <span>
              {zh ? '松开即可附带图片或文档（PNG/JPEG/WebP/PDF/CSV/TXT）' : 'Drop images or files to attach'}
            </span>
          </div>
        ) : null}

        {/* Focused Artifact Chip, Quoted Passage Chip, Uploaded Attachments Strip & Clinical Entity Chips */}
        {focusedArtifact !== null
          || (quotedText !== null && quotedText.trim().length > 0)
          || attachments.length > 0
          || attachedEntities.length > 0 ? (
          <div className="flex flex-col gap-1.5 border-b border-border/60 px-2.5 pt-2 pb-1.5">
            {attachments.length > 0 ? (
              <div className="space-y-1" data-testid="assistant-attachment-strip">
                <div className="flex flex-wrap items-center gap-1.5">
                  {attachments.map((att) => {
                    const thumbSrc = att.previewUrl ?? att.uploaded?.url ?? null
                    const showThumb = att.isImage && thumbSrc !== null && !brokenThumbs[att.localId]
                    const metaBadge = att.uploaded?.pageCount !== undefined
                      ? (zh ? `${att.uploaded.pageCount} 页` : `${att.uploaded.pageCount}p`)
                      : att.uploaded?.rowCount !== undefined
                        ? (zh ? `${att.uploaded.rowCount} 行` : `${att.uploaded.rowCount} rows`)
                        : null
                    return (
                      <div
                        className={`relative flex max-w-[15rem] items-center gap-1.5 rounded-lg border px-1.5 py-1 text-xs ${
                          att.status === 'error'
                            ? 'border-destructive/60 bg-destructive/10 text-destructive'
                            : 'border-border bg-muted/40 text-foreground'
                        }`}
                        data-attachment-status={att.status}
                        data-testid={`assistant-attachment-chip-${att.localId}`}
                        key={att.localId}
                      >
                        {showThumb ? (
                          <Button
                            aria-label={zh ? `预览图片 ${att.name}` : `Preview image ${att.name}`}
                            className="relative size-10 shrink-0 overflow-hidden rounded-md border border-border/70 p-0"
                            onClick={() => setLightboxImage({
                              name: att.name,
                              url: thumbSrc,
                              sizeBytes: att.sizeBytes,
                              width: att.uploaded?.width,
                              height: att.uploaded?.height,
                            })}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <img
                              alt={att.name}
                              className="size-full object-cover"
                              onError={() => setBrokenThumbs(prev => ({ ...prev, [att.localId]: true }))}
                              src={thumbSrc}
                            />
                            {att.status === 'uploading' ? (
                              <span className="absolute inset-0 flex items-center justify-center bg-background/70">
                                <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-foreground" />
                              </span>
                            ) : null}
                          </Button>
                        ) : (
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background/80 text-muted-foreground">
                            {att.status === 'uploading' ? (
                              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-info" />
                            ) : att.isImage ? (
                              <ImageIcon aria-hidden="true" className="size-3.5 text-info" />
                            ) : att.uploaded?.kind === 'table' || /\.(?:csv|tsv)$/i.test(att.name) ? (
                              <FileSpreadsheetIcon aria-hidden="true" className="size-3.5 text-success" />
                            ) : (
                              <FileTextIcon aria-hidden="true" className="size-3.5 text-info" />
                            )}
                          </span>
                        )}
                        <div className="min-w-0 flex-1 pr-4">
                          <div className="truncate text-[0.72rem] font-medium leading-tight">{att.name}</div>
                          <div className="flex items-center gap-1 text-[0.65rem] text-muted-foreground tabular-nums">
                            <span>{formatFileSize(att.sizeBytes)}</span>
                            {metaBadge !== null ? <span>· {metaBadge}</span> : null}
                            {att.status === 'uploading' ? <span>· {zh ? '上传中…' : 'Uploading…'}</span> : null}
                            {att.status === 'error' ? <span className="text-destructive">· {zh ? '失败' : 'Failed'}</span> : null}
                          </div>
                        </div>
                        {onRemoveAttachment !== undefined ? (
                          <Button
                            aria-label={zh ? `移除附件 ${att.name}` : `Remove attachment ${att.name}`}
                            className="absolute top-0.5 right-0.5 size-4 p-0 text-muted-foreground hover:text-foreground"
                            data-testid={`assistant-attachment-remove-${att.localId}`}
                            disabled={sendPending}
                            onClick={() => onRemoveAttachment(att.localId)}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <XIcon aria-hidden="true" className="size-2.5" />
                          </Button>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
                <div className="text-[0.65rem] text-muted-foreground">
                  {zh
                    ? '安全提示：仅上传已去标识化资料，切勿包含真实患者姓名、身份证号或手机号。'
                    : 'Privacy note: Upload de-identified files only; never include real patient identifiers.'}
                </div>
              </div>
            ) : null}
            {focusedArtifact !== null ? (
              <div
                className="flex items-center justify-between gap-2 rounded-lg border border-info/45 bg-info/10 px-2 py-1 text-xs"
                data-testid="assistant-focused-artifact-chip"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <FileCode2Icon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                  <span className="truncate font-medium text-foreground">
                    {zh ? '当前聚焦产物：' : 'Editing artifact: '}
                    {focusedArtifact.title}
                  </span>
                  {focusedArtifact.revision !== undefined ? (
                    <Badge className="shrink-0 px-1 py-0 text-[0.625rem] tabular-nums" variant="secondary">
                      v{focusedArtifact.revision}
                    </Badge>
                  ) : null}
                </div>
                {onClearFocusedArtifact !== undefined ? (
                  <Button
                    aria-label={zh ? '取消聚焦当前产物，恢复普通问答' : 'Clear focused artifact'}
                    data-testid="assistant-focused-artifact-clear"
                    onClick={onClearFocusedArtifact}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            ) : null}

            {quotedText !== null && quotedText.trim().length > 0 ? (
              <div
                className="flex items-start justify-between gap-2 rounded-lg border border-border/80 bg-muted/40 px-2 py-1 text-xs"
                data-testid="assistant-quote-chip"
              >
                <div className="flex min-w-0 items-start gap-1.5">
                  <CornerDownRightIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-info" />
                  <span className="line-clamp-2 text-muted-foreground">{quotedText}</span>
                </div>
                <Button
                  aria-label={zh ? '清除引用片段' : 'Clear quoted passage'}
                  onClick={onClearQuote}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <XIcon aria-hidden="true" />
                </Button>
              </div>
            ) : null}

            {attachedEntities.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                {attachedEntities.map(entity => (
                  <span
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-secondary/70 py-0.5 pr-1 pl-2 text-[0.6875rem] text-secondary-foreground"
                    data-testid={`assistant-entity-chip-${entity.id}`}
                    key={entity.id}
                  >
                    <AtSignIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
                    <span className="truncate">{entity.label}</span>
                    <Button
                      aria-label={zh ? `移除已引用的 ${entity.label}` : `Remove attached ${entity.label}`}
                      className="size-4 p-0"
                      onClick={() => onRemoveEntity(entity.id)}
                      size="icon-xs"
                      type="button"
                      variant="ghost"
                    >
                      <XIcon aria-hidden="true" className="size-2.5" />
                    </Button>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <Field className="gap-0">
          <FieldLabel className="sr-only" htmlFor="clinician-assistant-composer">
            {zh ? '向临床助手提问' : 'Ask clinician assistant'}
          </FieldLabel>
          <Textarea
            className={isHero
              ? 'cm-assistant-scroll max-h-44 min-h-20 resize-none overflow-y-auto border-0 bg-transparent px-3.5 pt-3 pb-1.5 text-sm leading-relaxed shadow-none focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent'
              : 'cm-assistant-scroll max-h-36 min-h-9 resize-none overflow-y-auto border-0 bg-transparent px-3 pt-2.5 pb-1 text-sm leading-relaxed shadow-none focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent'}
            disabled={sendPending}
            id="clinician-assistant-composer"
            maxLength={16_000}
            onChange={event => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                if (mentionPickerOpen) {
                  event.preventDefault()
                  setMentionPickerOpen(false)
                  return
                }
                if (pendingBranchEdit !== null && onCancelBranchEdit !== undefined) {
                  event.preventDefault()
                  onCancelBranchEdit()
                  return
                }
              }
              // IME-safe Enter submission (guards WebKit keyCode 229).
              if (event.key !== 'Enter' || event.shiftKey) return
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              if (isRunning) {
                handleSubmitIntent(event.ctrlKey || event.metaKey ? 'steer' : 'followUp')
              } else {
                handleSubmitIntent('reject')
              }
            }}
            placeholder={pendingBranchEdit !== null
              ? (zh
                  ? '修改提问内容后按 Enter 发送并创建新分支（Esc 取消）…'
                  : 'Edit prompt and press Enter to branch (Esc to cancel)…')
              : isRunning
                ? (zh
                    ? '生成中…可输入引导或排队消息（Enter 排队，Ctrl+Enter 引导）…'
                    : 'Streaming… type to queue (Enter) or steer (Ctrl+Enter)…')
                : (zh
                    ? '输入临床问题，粘贴/拖拽图片或文档，@ 引用病例，或 / 查看指令（Enter 发送）…'
                    : 'Ask a clinical question, paste/drop images or files, @ attach data, or / for commands…')}
            ref={assignTextareaRef}
            rows={1}
            value={value}
          />
        </Field>

        <div className="cm-composer-toolbar flex w-full min-w-0 flex-nowrap items-center justify-between gap-1 px-2 pt-1 pb-2">
          <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-hidden">
            <AssistantModelPicker
              catalog={catalog}
              catalogFetching={catalogFetching}
              onRefreshCatalog={onRefreshCatalog}
              zh={zh}
            />
            <AssistantThinkingPicker
              catalog={catalog}
              genUiMode={genUiMode}
              onChangeGenUiMode={onChangeGenUiMode}
              onTogglePresentation={onTogglePresentation}
              presentationEnabled={presentationEnabled}
              presentationToggleDisabled={presentationToggleDisabled}
              zh={zh}
            />
            {attachmentsEnabled ? (
              <FileInputTrigger
                render={
                  <Button
                    aria-label={zh ? '上传图片或文档附件（支持粘贴与拖拽）' : 'Attach images or files'}
                    className="h-7 shrink-0 gap-0.5 rounded-[7px] px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    data-testid="assistant-attach-trigger"
                    disabled={sendPending || attachments.length >= AGENT_ATTACHMENT_LIMITS.maxFilesPerMessage}
                    size="xs"
                    title={zh ? '上传图片或文档（PNG/JPEG/WebP/PDF/CSV/TXT，可直接粘贴截图或拖拽）' : 'Attach images or documents'}
                    type="button"
                    variant="ghost"
                  />
                }
              >
                <PaperclipIcon aria-hidden="true" className="size-3.5" />
                {attachments.length > 0 ? (
                  <span className="font-mono text-[0.65rem] tabular-nums">{attachments.length}</span>
                ) : null}
              </FileInputTrigger>
            ) : null}
            {clinicalEntities.length > 0 ? (
              <Button
                aria-label={zh ? '引用当前病例临床数据 (@)' : 'Attach clinical entity (@)'}
                aria-pressed={mentionPickerOpen}
                className="h-7 shrink-0 gap-0.5 rounded-[7px] px-1.5 text-xs text-muted-foreground hover:text-foreground"
                data-testid="assistant-mention-trigger"
                onClick={() => setMentionPickerOpen(prev => !prev)}
                size="xs"
                title={zh ? '引用检验/影像/体征 (@)' : 'Attach clinical data (@)'}
                type="button"
                variant="ghost"
              >
                <AtSignIcon aria-hidden="true" className="size-3.5" />
              </Button>
            ) : null}
            <AssistantVoiceDictateButton
              disabled={sendPending}
              isListening={dictation.isListening}
              onToggle={dictation.toggleDictation}
              zh={zh}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <ContextOccupancyRing
              compactDisabled={isRunning || sendPending}
              latestCall={latestContextCall}
              onCompact={onCompact}
              onToggle={onOpenContextInspector}
              open={contextInspectorOpen}
              zh={zh}
            />

            {isRunning ? (
              <>
                {canSend ? (
                  <>
                    <Button
                      aria-label={zh ? '立即引导当前生成' : 'Steer current run'}
                      className="h-7 gap-1 rounded-[7px] px-2 text-xs"
                      data-testid="assistant-steer-btn"
                      disabled={sendPending}
                      onClick={() => handleSubmitIntent('steer')}
                      size="xs"
                      title={zh ? '在当前步骤后立即注入引导 (Ctrl+Enter)' : 'Steer after current step (Ctrl+Enter)'}
                      type="button"
                      variant="outline"
                    >
                      <SendHorizontalIcon aria-hidden="true" className="size-3" />
                      <span className="hidden @[22rem]:inline">{zh ? '引导' : 'Steer'}</span>
                    </Button>
                    <Button
                      aria-label={zh ? '加入后续排队' : 'Queue follow-up message'}
                      className="h-7 gap-1 rounded-[7px] px-2 text-xs"
                      data-testid="assistant-queue-btn"
                      disabled={sendPending}
                      onClick={() => handleSubmitIntent('followUp')}
                      size="xs"
                      title={zh ? '当前回复完成后自动继续发送 (Enter)' : 'Send automatically after current turn (Enter)'}
                      type="button"
                      variant="secondary"
                    >
                      <span className="hidden @[22rem]:inline">{zh ? '排队' : 'Queue'}</span>
                      <ArrowUpIcon aria-hidden="true" className="size-3 @[22rem]:hidden" />
                    </Button>
                  </>
                ) : null}
                <Button
                  aria-label={zh ? '停止生成' : 'Stop generation'}
                  className="h-7 gap-1 rounded-[7px] px-2"
                  disabled={stopPending}
                  onClick={onStop}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  <SquareIcon aria-hidden="true" className="size-3 fill-current" />
                  <span className="hidden @[20rem]:inline">{zh ? '停止' : 'Stop'}</span>
                </Button>
              </>
            ) : (
              <Button
                aria-label={zh ? '发送临床助手消息' : 'Send assistant message'}
                className="cm-composer-send size-7 rounded-[7px] p-0"
                disabled={!canSend || sendPending}
                size="icon-sm"
                title={zh ? '发送 (Enter)' : 'Send (Enter)'}
                type="submit"
                variant="default"
              >
                <ArrowUpIcon aria-hidden="true" className="size-4" />
              </Button>
            )}
          </div>
        </div>
      </div>
      {isHero && heroFooter !== undefined ? (
        <div className="cm-composer-hero-tray">{heroFooter}</div>
      ) : null}
      </div>
      </FileInputDropzone>
      </FileInput>
      <AttachmentLightboxDialog
        image={lightboxImage}
        onClose={() => setLightboxImage(null)}
        zh={zh}
      />
    </form>
  )
}
