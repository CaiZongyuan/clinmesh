import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import type { ArtifactSource } from '@clinmesh/contracts/artifacts'
import {
  LazyOpenUiWidgetRenderer,
  extractOpenUiTextSummary,
} from '@clinmesh/openui/clinical'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  BookmarkCheckIcon,
  BookmarkPlusIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LayersIcon,
  Maximize2Icon,
  PlayIcon,
  RefreshCwIcon,
  SparklesIcon,
  WrenchIcon,
} from 'lucide-react'
import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import { getSessionWidgetContent, promoteWidgetToArtifact } from './artifact-api.ts'
import { exportArtifactToOfflineFile } from './artifact-export.ts'
import { IsolatedWidgetFrame } from './isolated-widget-frame.tsx'
import {
  acquireInlineWidgetFrameSlot,
  releaseInlineWidgetFrameSlot,
  useIsInlineWidgetFrameActive,
} from './widget-frame-pool.ts'

export type WidgetContentBlock = Extract<AgentContentBlock, { type: 'widget' }>

function formatByteSize(bytes?: number): string {
  if (bytes === undefined || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

export function ArtifactSourcesPopover({
  sources,
  zh,
}: {
  sources: readonly ArtifactSource[]
  zh: boolean
}): React.JSX.Element | null {
  if (sources.length === 0) return null
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            className="h-6 gap-1 px-1.5 text-[11px]"
            size="xs"
            type="button"
            variant="ghost"
          />
        }
      >
        <LayersIcon aria-hidden="true" className="size-3 text-muted-foreground" />
        <span className="tabular-nums">{zh ? `来源 ${sources.length}` : `${sources.length} sources`}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <div className="mb-2 text-xs font-medium text-foreground">
          {zh ? '临床数据来源与假设标注' : 'Clinical Sources & Assumptions'}
        </div>
        <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto text-[11px]">
          {sources.map((src, idx) => (
            <li className="rounded-md border bg-muted/40 px-2 py-1.5" key={`${src.kind}-${src.label}-${idx}`}>
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-medium text-foreground">{src.label}</span>
                <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">
                  {src.kind}
                </Badge>
              </div>
              {(src.observedAt || src.refId || src.note) ? (
                <div className="mt-0.5 text-[10px] text-muted-foreground">
                  {[src.observedAt, src.refId, src.note].filter(Boolean).join(' · ')}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

export interface GenerativeWidgetCardProps {
  sessionId: string
  block: WidgetContentBlock
  zh: boolean
  presentationEnabled?: boolean
  onOpenArtifact?: (artifact: { artifactId: string; versionId: string; title: string }) => void
  onOpenInFullChat?: () => void
  onAskFix?: (prompt: string) => void
  onNavigate?: (path: string) => void
  onAskAssistant?: (prompt: string) => void
}

export function GenerativeWidgetCard({
  sessionId,
  block,
  zh,
  presentationEnabled = true,
  onOpenArtifact,
  onOpenInFullChat,
  onAskFix,
  onNavigate,
  onAskAssistant,
}: GenerativeWidgetCardProps): React.JSX.Element {
  const queryClient = useQueryClient()
  const containerRef = useRef<HTMLDivElement>(null)
  const slotId = `${sessionId}:${block.callId}`
  const [hasEnteredViewport, setHasEnteredViewport] = useState(
    () => typeof IntersectionObserver === 'undefined' || block.status === 'streaming',
  )
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [promotedArtifact, setPromotedArtifact] = useState<{
    artifactId: string
    versionId: string
    title: string
  } | null>(null)
  const [exporting, setExporting] = useState(false)
  const [copiedSummary, setCopiedSummary] = useState(false)
  const copiedTimerRef = useRef<number | null>(null)
  const capabilitiesQuery = useRuntimeCapabilities()
  const localFileExportAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'local-file-export')
  const lastPreviewHtmlRef = useRef<string>('')
  if (block.previewHtml && block.previewHtml.trim().length > 0) {
    lastPreviewHtmlRef.current = block.previewHtml
  }
  const lastPreviewProgramRef = useRef<string>('')
  if (block.previewProgram && block.previewProgram.trim().length > 0) {
    lastPreviewProgramRef.current = block.previewProgram
  }
  const contentQuery = useQuery({
    queryKey: ['session-widget', sessionId, block.callId],
    queryFn: ({ signal }) => getSessionWidgetContent(sessionId, block.callId, signal),
    enabled: block.status === 'ready' && hasEnteredViewport && presentationEnabled,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const isOpenUi = block.format === 'openui' || contentQuery.data?.format === 'openui'

  const isFrameActive = useIsInlineWidgetFrameActive(slotId)

  useEffect(() => () => {
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current)
    }
  }, [])

  // Lazy mount on viewport entry
  useEffect(() => {
    if (block.status === 'streaming') {
      setHasEnteredViewport(true)
      return
    }
    const el = containerRef.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setHasEnteredViewport(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(entry => entry.isIntersecting)) {
          setHasEnteredViewport(true)
          observer.disconnect()
        }
      },
      { rootMargin: '320px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [block.status])

  // Acquire LRU iframe slot strictly for HTML widgets (OpenUI renders natively via React with zero iframe).
  useEffect(() => {
    if (isOpenUi) return
    if ((block.status !== 'streaming' && block.status !== 'ready') || !hasEnteredViewport || !presentationEnabled) return
    acquireInlineWidgetFrameSlot(slotId)
    return () => {
      releaseInlineWidgetFrameSlot(slotId)
    }
  }, [block.status, hasEnteredViewport, isOpenUi, presentationEnabled, slotId])

  const promoteMutation = useMutation({
    mutationFn: () => promoteWidgetToArtifact({
      sessionId,
      callId: block.callId,
    }),
    onSuccess: (mutation) => {
      const next = {
        artifactId: mutation.artifact.artifactId,
        versionId: mutation.version.versionId,
        title: mutation.artifact.title,
      }
      setPromotedArtifact(next)
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] })
    },
  })

  const resolvedTitle = contentQuery.data?.title ?? (block.title || (isOpenUi ? (zh ? '智能视图' : 'Intelligence UI') : (zh ? '临床可视化小组件' : 'Clinical Widget')))
  const resolvedSources = contentQuery.data?.sources ?? block.sources ?? []
  const resolvedBytes = contentQuery.data?.contentBytes ?? block.contentBytes
  const resolvedLibraryVersion = contentQuery.data?.libraryVersion ?? block.libraryVersion
  const finalHtml = block.status === 'ready' ? contentQuery.data?.html : undefined
  const activeFrameHtml = finalHtml ?? (block.previewHtml?.trim() ? block.previewHtml : lastPreviewHtmlRef.current)
  const activeFrameMode: 'preview' | 'final' = finalHtml ? 'final' : 'preview'
  const finalProgram = block.status === 'ready' ? contentQuery.data?.program : undefined
  const activeOpenUiProgram = finalProgram ?? (block.previewProgram?.trim() ? block.previewProgram : lastPreviewProgramRef.current)
  const shouldRenderOpenUi = isOpenUi
    && hasEnteredViewport
    && presentationEnabled
    && (
      (block.status === 'streaming' && activeOpenUiProgram.length > 0)
      || (block.status === 'ready' && !contentQuery.isError && activeOpenUiProgram.length > 0)
    )
  const shouldKeepLiveFrame = !isOpenUi
    && (
      (block.status === 'streaming' && activeFrameHtml.length > 0)
      || (block.status === 'ready' && isFrameActive && !contentQuery.isError && activeFrameHtml.length > 0)
    )

  const handleOpenUiRuntimeError = useCallback((message: string | null) => {
    setRuntimeError(message)
  }, [])

  const handleCopyOpenUiSummary = async () => {
    if (!activeOpenUiProgram) return
    const text = extractOpenUiTextSummary(activeOpenUiProgram, resolvedTitle, resolvedSources, zh)
    try {
      await navigator.clipboard?.writeText(text)
      setCopiedSummary(true)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopiedSummary(false), 2000)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }

  const handleExpandToPanel = async () => {
    if (promotedArtifact) {
      onOpenArtifact?.(promotedArtifact)
      return
    }
    try {
      const mutation = await promoteMutation.mutateAsync()
      onOpenArtifact?.({
        artifactId: mutation.artifact.artifactId,
        versionId: mutation.version.versionId,
        title: mutation.artifact.title,
      })
    } catch {
      // Error surfaced via promoteMutation.isError
    }
  }

  const handleOfflineExport = async () => {
    if (!localFileExportAllowed) {
      setRuntimeError(zh ? '导出到本机文件已被部署策略关闭。' : 'Local file export is closed by deployment policy.')
      return
    }
    const html = contentQuery.data?.html ?? block.previewHtml
    if (!html) return
    setExporting(true)
    try {
      await exportArtifactToOfflineFile({
        title: resolvedTitle,
        kind: 'html',
        content: html,
        sources: resolvedSources,
      })
    } finally {
      setExporting(false)
    }
  }

  const handleAskFix = () => {
    const errText = runtimeError ?? block.error ?? (zh ? '渲染异常' : 'Render error')
    onAskFix?.(
      zh
        ? `刚才生成的可视化小组件「${resolvedTitle}」渲染报错：${errText}。请检查代码（避免外部 CDN 或语法错误）并重新生成。`
        : `The widget "${resolvedTitle}" failed to render: ${errText}. Please fix it without external CDNs and render again.`,
    )
  }

  // Presentation toggled off in clinical drawer: render lightweight historical summary card
  if (!presentationEnabled && block.status === 'ready') {
    return (
      <div
        className="my-2 flex items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2.5 text-xs"
        data-cm-widget-card="readonly-summary"
        ref={containerRef}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
            <span className="truncate">{resolvedTitle}</span>
            <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
              {zh ? '交互小组件' : 'Widget'}
            </Badge>
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            {zh
              ? '当前门诊侧栏已关闭可视化扩展，历史组件保持只读摘要。'
              : 'Interactive presentation is off in this drawer; historical widget shown as summary.'}
          </div>
        </div>
        {onOpenInFullChat ? (
          <Button onClick={onOpenInFullChat} size="xs" type="button" variant="outline">
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '在全屏聊天查看' : 'Open in Chat'}</span>
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <div
      className="my-2 overflow-hidden rounded-lg border bg-card"
      data-cm-widget-card={block.status}
      ref={containerRef}
    >
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
          <span className="truncate text-xs font-medium text-foreground">{resolvedTitle}</span>
          {block.status === 'streaming' ? (
            <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
              {zh ? '实时构建中…' : 'Streaming…'}
            </Badge>
          ) : block.status === 'cancelled' ? (
            <Badge className="h-4 px-1.5 text-[10px]" variant="outline">
              {zh ? '已中断' : 'Cancelled'}
            </Badge>
          ) : block.status === 'error' ? (
            <Badge className="h-4 px-1.5 text-[10px]" variant="destructive">
              {zh ? '生成失败' : 'Failed'}
            </Badge>
          ) : resolvedBytes ? (
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {formatByteSize(resolvedBytes)}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <ArtifactSourcesPopover sources={resolvedSources} zh={zh} />
          {block.status === 'ready' && isOpenUi ? (
            <Button
              aria-label={zh ? '复制结构化摘要' : 'Copy structured summary'}
              className="h-6 gap-1 px-1.5 text-[11px]"
              disabled={!activeOpenUiProgram}
              onClick={() => { void handleCopyOpenUiSummary() }}
              size="xs"
              type="button"
              variant="ghost"
            >
              {copiedSummary
                ? <CheckIcon aria-hidden="true" className="size-3 text-success" />
                : <CopyIcon aria-hidden="true" className="size-3" />}
              <span>{copiedSummary ? (zh ? '已复制' : 'Copied') : (zh ? '复制摘要' : 'Copy')}</span>
            </Button>
          ) : block.status === 'ready' ? (
            <>
              {promotedArtifact ? (
                <Button
                  className="h-6 gap-1 px-1.5 text-[11px]"
                  onClick={() => onOpenArtifact?.(promotedArtifact)}
                  size="xs"
                  type="button"
                  variant="secondary"
                >
                  <BookmarkCheckIcon aria-hidden="true" className="size-3 text-success" />
                  <span>{zh ? '已存产物' : 'Saved'}</span>
                </Button>
              ) : (
                <Button
                  agentResponsibility
                  className="h-6 gap-1 px-1.5 text-[11px]"
                  disabled={promoteMutation.isPending}
                  onClick={() => promoteMutation.mutate()}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <BookmarkPlusIcon aria-hidden="true" className="size-3" />
                  <span>{promoteMutation.isPending ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存为产物' : 'Save Artifact')}</span>
                </Button>
              )}
              {onOpenArtifact ? (
                <Button
                  agentResponsibility
                  aria-label={zh ? '在产物工作区展开' : 'Expand in artifact panel'}
                  className="h-6 gap-1 px-1.5 text-[11px]"
                  disabled={promoteMutation.isPending}
                  onClick={() => { void handleExpandToPanel() }}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <Maximize2Icon aria-hidden="true" className="size-3" />
                  <span className="hidden sm:inline">{zh ? '展开' : 'Expand'}</span>
                </Button>
              ) : null}
              <Button
                aria-label={localFileExportAllowed
                  ? (zh ? '离线导出单文件 HTML' : 'Export offline HTML')
                  : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export closed by deployment policy')}
                className="h-6 px-1.5 text-[11px]"
                disabled={!contentQuery.data?.html || exporting || !localFileExportAllowed}
                onClick={() => { void handleOfflineExport() }}
                size="xs"
                title={localFileExportAllowed
                  ? undefined
                  : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export closed by deployment policy')}
                type="button"
                variant="ghost"
              >
                <DownloadIcon aria-hidden="true" className="size-3" />
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Streaming progress line */}
      {block.status === 'streaming' ? (
        <div aria-hidden="true" className="cm-widget-stream-bar h-0.5 w-full bg-muted" />
      ) : null}

      {/* Body */}
      {block.status === 'error' ? (
        <div className="flex items-start justify-between gap-3 bg-destructive/5 px-3 py-2.5 text-xs text-destructive">
          <div className="flex items-start gap-2">
            <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{block.error || (zh ? '小组件校验未通过或生成失败。' : 'Widget generation failed.')}</span>
          </div>
          {onAskFix ? (
            <Button onClick={handleAskFix} size="xs" type="button" variant="outline">
              <WrenchIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '让助手修复' : 'Ask to fix'}</span>
            </Button>
          ) : null}
        </div>
      ) : block.status === 'cancelled' ? (
        <div className="px-3 py-3 text-xs text-muted-foreground">
          {zh ? '该可视化小组件在生成过程中已中断，未落盘完整内容。' : 'Widget generation was cancelled before completion.'}
        </div>
      ) : shouldRenderOpenUi ? (
        <Suspense
          fallback={(
            <div className="flex items-center gap-2 px-3 py-6 text-xs text-muted-foreground">
              <SparklesIcon aria-hidden="true" className="size-3.5 animate-pulse text-primary" />
              <span>{zh ? '正在按需加载智能视图引擎…' : 'Loading Intelligence UI renderer…'}</span>
            </div>
          )}
        >
          <LazyOpenUiWidgetRenderer
            callId={block.callId}
            isStreaming={block.status === 'streaming' || !finalProgram}
            libraryVersion={resolvedLibraryVersion}
            onAskAssistant={onAskAssistant ?? onAskFix}
            onNavigate={onNavigate}
            onRuntimeError={handleOpenUiRuntimeError}
            program={activeOpenUiProgram}
            sessionId={sessionId}
            sources={resolvedSources}
            title={resolvedTitle}
            zh={zh}
          />
        </Suspense>
      ) : shouldKeepLiveFrame ? (
        <IsolatedWidgetFrame
          html={activeFrameHtml}
          kind="html"
          minHeight={150}
          mode={activeFrameMode}
          onRuntimeError={(msg) => setRuntimeError(msg)}
          revision={block.revision}
          title={resolvedTitle}
        />
      ) : block.status === 'streaming' ? (
        <div className="flex items-center gap-2 px-3 py-6 text-xs text-muted-foreground">
          <SparklesIcon aria-hidden="true" className="size-3.5 animate-pulse text-primary" />
          <span>{zh ? '正在接收并构建临床可视化结构…' : 'Streaming clinical visualization markup…'}</span>
        </div>
      ) : contentQuery.isError ? (
        <div className="flex items-center justify-between gap-2 px-3 py-3 text-xs text-destructive">
          <span>{zh ? '无法加载小组件正文，请稍后重试。' : 'Failed to load widget content.'}</span>
          <Button onClick={() => { void contentQuery.refetch() }} size="xs" type="button" variant="outline">
            <RefreshCwIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '重试' : 'Retry'}</span>
          </Button>
        </div>
      ) : !isFrameActive ? (
        <div className="flex items-center justify-between gap-3 bg-muted/20 px-3 py-3 text-xs text-muted-foreground">
          <div className="min-w-0">
            <div className="font-medium text-foreground">{resolvedTitle}</div>
            <div className="text-[11px]">
              {zh
                ? '为保障流畅度，当前最多保持 3 个同屏交互视图；点击可随时重新激活。'
                : 'Paused to stay within the 3-frame memory budget; click to reactivate.'}
            </div>
          </div>
          <Button
            onClick={() => acquireInlineWidgetFrameSlot(slotId)}
            size="xs"
            type="button"
            variant="outline"
          >
            <PlayIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '激活视图' : 'Activate'}</span>
          </Button>
        </div>
      ) : (
        <div className="px-3 py-6 text-center text-xs text-muted-foreground">
          {zh ? '正在加载安全沙箱视图…' : 'Loading sandboxed widget…'}
        </div>
      )}

      {/* Runtime script/CSP error callout with Ask-to-Fix */}
      {runtimeError ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-destructive/5 px-3 py-2 text-[11px] text-destructive">
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{runtimeError}</span>
          </span>
          {onAskFix ? (
            <Button onClick={handleAskFix} size="xs" type="button" variant="outline">
              <WrenchIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '让助手修复' : 'Ask to fix'}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {promoteMutation.isError ? <p className="border-t px-3 py-1 text-xs text-destructive">{zh ? '保存失败，请重试' : 'Save failed'}</p> : null}
    </div>
  )
}
