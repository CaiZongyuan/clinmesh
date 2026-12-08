import { OPEN_ARTIFACT_HARNESS_NAME } from '@clinmesh/contracts/open-artifact'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  embedArtifact,
  type EmbedSavedState,
  type EmbeddedArtifact,
} from '@open-artifact/harness-kit/embed'
import {
  AlertTriangleIcon,
  CheckIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  formatOpenArtifactTypeLabel,
  isTrustedEmbedUrl,
} from './open-artifact-api.ts'
import { openArtifactTypeIcon } from './open-artifact-card.tsx'
import { useArtifactPanelWidth } from '../../features/assistant/index.ts'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'

export interface OpenArtifactFrameProps {
  artifactId: string
  url: string
  viewUrl: string
  title: string
  artifactType: string
  embedOrigins: readonly string[]
  zh: boolean
  onClose: () => void
  onRefreshUrl?: () => void
  onNewSession?: (prompt: string) => void
  onOpenSession?: (sessionId: string) => void
  onCommentSent?: (text: string) => void
}

function readHostColorScheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light'
  const root = document.documentElement
  if (root.classList.contains('dark') || root.dataset.theme === 'dark') {
    return 'dark'
  }
  return 'light'
}

export function OpenArtifactFrame({
  artifactId,
  viewUrl,
  title,
  artifactType,
  embedOrigins,
  zh,
  onClose,
  onRefreshUrl,
  onNewSession,
  onOpenSession,
  onCommentSent,
}: OpenArtifactFrameProps): React.JSX.Element {
  const { width, resize, reset } = useArtifactPanelWidth()
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const embeddedRef = useRef<EmbeddedArtifact | null>(null)
  const dragStartRef = useRef<{ x: number; width: number } | null>(null)

  const [shellReady, setShellReady] = useState(false)
  const [resolvedTitle, setResolvedTitle] = useState(title)
  const [resolvedType, setResolvedType] = useState(artifactType)
  const [savedState, setSavedState] = useState<EmbedSavedState | null>(null)
  const [pendingUnsavedAction, setPendingUnsavedAction] = useState<'close' | 'refresh' | null>(null)
  const [frameError, setFrameError] = useState<string | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const capabilitiesQuery = useRuntimeCapabilities()
  const localFileExportAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'local-file-export')

  const trusted = isTrustedEmbedUrl(viewUrl, embedOrigins)
  const Icon = openArtifactTypeIcon(resolvedType)
  const typeLabel = formatOpenArtifactTypeLabel(resolvedType, zh)

  useEffect(() => {
    setResolvedTitle(title)
  }, [artifactId, title, viewUrl])

  useEffect(() => {
    setResolvedType(artifactType)
  }, [artifactId, artifactType, viewUrl])

  useEffect(() => {
    setPendingUnsavedAction(null)
    setFrameError(null)
    setShellReady(false)
    setSavedState(null)
  }, [artifactId, viewUrl])

  const executeRefresh = useCallback(() => {
    setFrameError(null)
    setShellReady(false)
    setSavedState(null)
    setPendingUnsavedAction(null)
    setRefreshNonce(current => current + 1)
    onRefreshUrl?.()
  }, [onRefreshUrl])

  const requestRefresh = useCallback(() => {
    if (savedState?.leaveLosesWork && pendingUnsavedAction !== 'refresh') {
      setPendingUnsavedAction('refresh')
      return
    }
    executeRefresh()
  }, [executeRefresh, pendingUnsavedAction, savedState?.leaveLosesWork])

  const requestClose = useCallback(() => {
    if (savedState?.leaveLosesWork && pendingUnsavedAction !== 'close') {
      setPendingUnsavedAction('close')
      return
    }
    onClose()
  }, [onClose, pendingUnsavedAction, savedState?.leaveLosesWork])

  // Keep latest callbacks in a ref so state changes (such as unsaved close confirmation)
  // and unmemoized parent handlers never tear down and reload the embedded canvas iframe.
  const callbacksRef = useRef({
    onCommentSent,
    onNewSession,
    onOpenSession,
    requestClose,
  })
  callbacksRef.current = {
    onCommentSent,
    onNewSession,
    onOpenSession,
    requestClose,
  }
  const agentNameRef = useRef(zh ? 'ClinMesh 助手' : 'ClinMesh Assistant')
  agentNameRef.current = zh ? 'ClinMesh 助手' : 'ClinMesh Assistant'

  // Mount @open-artifact/harness-kit/embed handshake only when viewUrl is verified in embedOrigins
  useEffect(() => {
    if (!trusted) return
    const iframe = iframeRef.current
    if (!iframe) return

    const view = embedArtifact(iframe, {
      url: viewUrl,
      harness: OPEN_ARTIFACT_HARNESS_NAME,
      agentName: agentNameRef.current,
      toolbar: localFileExportAllowed,
      switcher: true,
      theme: { scheme: readHostColorScheme() },
      onReady: (info) => {
        setShellReady(true)
        if (info.title) setResolvedTitle(info.title)
        if (info.type) setResolvedType(info.type)
      },
      onSaved: (state) => {
        setSavedState(state)
        if (!state.leaveLosesWork) {
          setPendingUnsavedAction(null)
        }
      },
      onNewSession: ({ prompt }) => {
        if (prompt) callbacksRef.current.onNewSession?.(prompt)
      },
      onOpenSession: ({ session }) => {
        if (session) callbacksRef.current.onOpenSession?.(session)
      },
      onCommentSent: ({ text }) => {
        if (text) callbacksRef.current.onCommentSent?.(text)
      },
      onClose: () => {
        callbacksRef.current.requestClose()
      },
      onError: (err) => {
        setFrameError(err instanceof Error ? err.message : String(err))
      },
    })
    embeddedRef.current = view

    // Sync light/dark theme changes live with Open Artifact Shell
    const observer = new MutationObserver(() => {
      view.setTheme({ scheme: readHostColorScheme() })
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme'],
    })

    return () => {
      observer.disconnect()
      view.destroy()
      embeddedRef.current = null
    }
  }, [artifactId, localFileExportAllowed, refreshNonce, trusted, viewUrl])

  return (
    <aside
      aria-label={zh ? `协作画布：${resolvedTitle}` : `Canvas: ${resolvedTitle}`}
      className="relative flex h-full shrink-0 border-l bg-card"
      data-cm-open-artifact-frame={artifactId}
      style={{ width }}
    >
      {/* Resizable left edge */}
      <div
        aria-label={zh ? '拖拽调整编辑器宽度（双击重置）' : 'Resize editor pane (double-click to reset)'}
        aria-orientation="vertical"
        aria-valuemax={860}
        aria-valuemin={380}
        aria-valuenow={width}
        className="group relative z-10 w-2 shrink-0 cursor-col-resize select-none outline-none"
        onDoubleClick={reset}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const step = event.shiftKey ? 32 : 12
          resize(width + (event.key === 'ArrowLeft' ? step : -step))
        }}
        onPointerCancel={() => { dragStartRef.current = null }}
        onPointerDown={(event) => {
          dragStartRef.current = { x: event.clientX, width }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (!dragStartRef.current) return
          const delta = dragStartRef.current.x - event.clientX
          resize(dragStartRef.current.width + delta)
        }}
        onPointerUp={() => { dragStartRef.current = null }}
        role="separator"
        tabIndex={0}
      >
        <div className="mx-auto h-full w-px bg-border transition-colors group-hover:bg-primary/60" />
      </div>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Header Bar */}
        <div className="flex items-center justify-between gap-2 border-b bg-card px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md border bg-info/10 text-info">
              <Icon aria-hidden="true" className="size-3.5" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-foreground">{resolvedTitle}</span>
                <Badge className="h-4 shrink-0 px-1.5 text-[10px]" variant="secondary">
                  {typeLabel}
                </Badge>
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span>{zh ? '协作画布' : 'Canvas'}</span>
                {savedState?.leaveLosesWork ? (
                  <Badge className="h-4 px-1 text-[10px]" variant="outline">
                    {zh ? '未保存更改' : 'Unsaved'}
                  </Badge>
                ) : shellReady ? (
                  <span className="inline-flex items-center gap-0.5 text-success">
                    <CheckIcon aria-hidden="true" className="size-3" />
                    <span>{zh ? '已就绪' : 'Ready'}</span>
                  </span>
                ) : trusted ? (
                  <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                    <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
                    <span>{zh ? '正在加载…' : 'Loading…'}</span>
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {onRefreshUrl ? (
              <Button
                aria-label={zh ? '刷新编辑器连接' : 'Refresh editor view'}
                onClick={requestRefresh}
                size="icon-xs"
                title={zh ? '刷新编辑器连接' : 'Refresh editor view'}
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              </Button>
            ) : null}
            {trusted ? (
              <Button
                aria-label={localFileExportAllowed
                  ? (zh ? '在新标签页打开' : 'Open in new tab')
                  : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export is closed by deployment policy')}
                data-testid="open-artifact-open-external-btn"
                disabled={!localFileExportAllowed}
                onClick={() => {
                  if (!localFileExportAllowed) return
                  window.open(viewUrl, '_blank', 'noopener,noreferrer')
                }}
                size="icon-xs"
                title={localFileExportAllowed
                  ? (zh ? '在新标签页打开' : 'Open in new tab')
                  : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export is closed by deployment policy')}
                type="button"
                variant="ghost"
              >
                <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
              </Button>
            ) : null}
            <Button
              aria-label={zh ? '关闭编辑器面板' : 'Close editor panel'}
              onClick={requestClose}
              size="icon-xs"
              title={zh ? '关闭编辑器面板' : 'Close editor panel'}
              type="button"
              variant="ghost"
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* Unsaved Work Confirmation Bar */}
        {pendingUnsavedAction !== null ? (
          <div className="flex items-center justify-between gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs">
            <span className="flex items-center gap-1.5 text-foreground">
              <AlertTriangleIcon aria-hidden="true" className="size-3.5 text-warning" />
              <span>
                {pendingUnsavedAction === 'refresh'
                  ? (zh ? '当前文档存在未保存更改，确认刷新编辑器连接？' : 'This document has unsaved changes. Refresh anyway?')
                  : (zh ? '当前文档存在未保存更改，确认关闭编辑面板？' : 'This document has unsaved changes. Close anyway?')}
              </span>
            </span>
            <div className="flex items-center gap-1.5">
              <Button onClick={() => setPendingUnsavedAction(null)} size="xs" type="button" variant="outline">
                {zh ? '继续编辑' : 'Keep editing'}
              </Button>
              <Button
                onClick={pendingUnsavedAction === 'refresh' ? executeRefresh : onClose}
                size="xs"
                type="button"
                variant="destructive"
              >
                {pendingUnsavedAction === 'refresh'
                  ? (zh ? '仍然刷新' : 'Refresh anyway')
                  : (zh ? '仍然关闭' : 'Close anyway')}
              </Button>
            </div>
          </div>
        ) : null}

        {!localFileExportAllowed ? (
          <div className="border-b px-3 py-2">
            <Alert data-testid="open-artifact-export-policy-banner">
              <ShieldAlertIcon aria-hidden="true" />
              <AlertDescription className="text-xs">
                {zh
                  ? '导出到本机文件已被部署策略关闭，已禁灰新标签页与画布导出入口。'
                  : 'Local file export is closed by deployment policy; external view and canvas export are disabled.'}
              </AlertDescription>
            </Alert>
          </div>
        ) : null}

        {frameError ? (
          <div className="border-b px-3 py-2">
            <Alert variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription className="text-xs">{frameError}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {/* Iframe Container or Untrusted Origin Refusal */}
        <div className="relative min-h-0 flex-1 bg-background">
          {!trusted ? (
            <div className="flex h-full items-center justify-center p-6">
              <Alert className="max-w-md" data-testid="open-artifact-untrusted-alert" variant="destructive">
                <ShieldAlertIcon aria-hidden="true" />
                <AlertTitle>
                  {zh ? '已阻止加载未授权的页面地址' : 'Blocked untrusted page origin'}
                </AlertTitle>
                <AlertDescription className="mt-1 flex flex-col gap-2 text-xs">
                  <p>
                    {zh
                      ? '该文档视图地址不在受信任的本地服务来源范围内，系统已拒绝在工作区内加载。'
                      : 'This document view URL is outside the trusted local service origins and has been blocked.'}
                  </p>
                  <code className="break-all rounded bg-muted px-1.5 py-1 text-[11px]">{viewUrl}</code>
                  {onRefreshUrl ? (
                    <div>
                      <Button onClick={executeRefresh} size="xs" type="button" variant="outline">
                        {zh ? '重新获取编辑地址' : 'Retry loading editor'}
                      </Button>
                    </div>
                  ) : null}
                </AlertDescription>
              </Alert>
            </div>
          ) : (
            <iframe
              className="size-full border-0 bg-background"
              data-testid="open-artifact-iframe"
              key={`${artifactId}:${refreshNonce}`}
              ref={iframeRef}
              referrerPolicy="no-referrer"
              title={resolvedTitle}
            />
          )}
        </div>
      </div>
    </aside>
  )
}
