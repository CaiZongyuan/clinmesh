import {
  MEDICAL_SPATIAL_EMBED_PROTOCOL,
  MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
  isMedicalSpatialLoopbackOrigin,
  medicalSpatialEmbedOpenCommandSchema,
  medicalSpatialEmbedOutboundMessageSchema,
  sanitizeMedicalSpatialPublicMessage,
  type MedicalSpatialEmbedFrameShownPayload,
  type MedicalSpatialSessionResponse,
} from '@clinmesh/contracts/medical-spatial'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  AlertTriangleIcon,
  CheckIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  buildMedicalSpatialIframeUrl,
  registerActiveMedicalSpatialLease,
  releaseMedicalSpatialLease,
  renewMedicalSpatialLease,
} from './medical-spatial-api.ts'

export interface MedicalSpatialFrameProps {
  readonly locale: WorkspaceLocale
  readonly session: MedicalSpatialSessionResponse
  readonly readOnly: boolean
  readonly practitionerRoleId?: string | null | undefined
  readonly title?: string | undefined
  readonly fillHeight?: boolean | undefined
  readonly heightClassName?: string | undefined
  readonly headerBadges?: React.ReactNode | undefined
  readonly headerActions?: React.ReactNode | undefined
  readonly testId?: string | undefined
  readonly onFrameShown?: ((payload: MedicalSpatialEmbedFrameShownPayload) => void) | undefined
  readonly onDirtyChange?: ((dirty: boolean) => void) | undefined
  readonly onStatusChange?: ((status: 'loading' | 'ready' | 'failed') => void) | undefined
  readonly onError?: ((message: string) => void) | undefined
  readonly onRetry?: (() => void) | undefined
}

function createRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `ms-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

export function MedicalSpatialFrame({
  locale,
  session,
  readOnly,
  practitionerRoleId,
  title,
  fillHeight = false,
  heightClassName,
  headerBadges,
  headerActions,
  testId = 'medical-spatial-frame',
  onFrameShown,
  onDirtyChange,
  onStatusChange,
  onError,
  onRetry,
}: MedicalSpatialFrameProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const effectiveReadOnly = readOnly || session.readOnly
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [dirty, setDirty] = useState(false)
  const [frameError, setFrameError] = useState<string | null>(null)
  const [invalidated, setInvalidated] = useState(false)

  const callbacksRef = useRef({ onFrameShown, onDirtyChange, onStatusChange, onError })
  callbacksRef.current = { onFrameShown, onDirtyChange, onStatusChange, onError }

  const parentOrigin = typeof window === 'undefined' ? '' : window.location.origin
  const iframeSrc = useMemo(
    () => buildMedicalSpatialIframeUrl({ ...session, readOnly: effectiveReadOnly }, parentOrigin),
    [effectiveReadOnly, parentOrigin, session],
  )
  const trustedLoopback = iframeSrc !== null && isMedicalSpatialLoopbackOrigin(session.origin)

  const updateStatus = useCallback((next: 'loading' | 'ready' | 'failed') => {
    setStatus(next)
    callbacksRef.current.onStatusChange?.(next)
  }, [])

  useEffect(() => {
    setDirty(false)
    setFrameError(null)
    setInvalidated(false)
    updateStatus(trustedLoopback ? 'loading' : 'failed')
  }, [session.leaseId, session.origin, session.projectId, trustedLoopback, updateStatus])

  useEffect(() => {
    if (!trustedLoopback) return

    let disposed = false
    let activeSessionId: string | null = null
    let frameShownReported = false
    let leaseReleased = false

    const releaseOnce = () => {
      if (leaseReleased) return
      leaseReleased = true
      void releaseMedicalSpatialLease(session.leaseId, {
        keepalive: true,
        practitionerRoleId,
      }).catch(() => undefined)
    }

    const unregisterSignOut = registerActiveMedicalSpatialLease({
      leaseId: session.leaseId,
      practitionerRoleId: practitionerRoleId ?? undefined,
      onInvalidate: () => {
        disposed = true
        activeSessionId = null
        leaseReleased = true
        setInvalidated(true)
      },
    })

    const handleMessage = (event: MessageEvent) => {
      if (disposed) return
      const iframeWindow = iframeRef.current?.contentWindow
      // Strict security boundary: exact origin, exact iframe window source, protocol & version v1.0.
      if (iframeWindow === null || iframeWindow === undefined || event.source !== iframeWindow) {
        return
      }
      if (event.origin !== session.origin) {
        return
      }
      const parsed = medicalSpatialEmbedOutboundMessageSchema.safeParse(event.data)
      if (!parsed.success) {
        return
      }
      const msg = parsed.data
      if (msg.protocol !== MEDICAL_SPATIAL_EMBED_PROTOCOL || msg.protocolVersion !== MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION) {
        return
      }

      if (msg.type === 'ready') {
        // Strictly pin to a single sessionId per mount: ignore duplicate or conflicting ready handshakes.
        if (activeSessionId !== null) return
        activeSessionId = msg.sessionId
        frameShownReported = false
        const openCommand = medicalSpatialEmbedOpenCommandSchema.parse({
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: msg.sessionId,
          requestId: createRequestId(),
          type: 'open',
          payload: {
            workspaceId: session.workspaceId,
            projectId: session.projectId,
            sessionToken: session.sessionToken,
            readOnly: effectiveReadOnly,
            ...(session.volumeRef === undefined ? {} : { volumeRef: session.volumeRef }),
            ...(session.segmentationRef === undefined ? {} : { segmentationRef: session.segmentationRef }),
          },
        })
        iframeWindow.postMessage(openCommand, session.origin)
        return
      }

      // Every post-handshake event MUST match the single-mount pinned sessionId.
      if (activeSessionId === null || msg.sessionId !== activeSessionId) {
        return
      }

      if (msg.type === 'frameShown') {
        if (msg.payload.projectId !== session.projectId) {
          return
        }
        updateStatus('ready')
        if (!frameShownReported) {
          frameShownReported = true
          callbacksRef.current.onFrameShown?.(msg.payload)
        }
        return
      }

      if (msg.type === 'dirtyChanged') {
        const nextDirty = effectiveReadOnly ? false : Boolean(msg.payload.dirty)
        setDirty(nextDirty)
        callbacksRef.current.onDirtyChange?.(nextDirty)
        return
      }

      if (msg.type === 'error') {
        const safeMessage = sanitizeMedicalSpatialPublicMessage(
          msg.payload?.message,
          zh ? '三维影像视图加载失败，请重试。' : '3D imaging viewer failed to load. Please retry.',
        )
        setFrameError(safeMessage)
        callbacksRef.current.onError?.(safeMessage)
        if (!frameShownReported && msg.payload?.commandType === 'open') {
          updateStatus('failed')
        }
      }
    }

    const handlePageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) {
        disposed = true
        activeSessionId = null
        releaseOnce()
      }
    }

    window.addEventListener('message', handleMessage)
    window.addEventListener('pagehide', handlePageHide)

    const heartbeatTimer = window.setInterval(() => {
      if (disposed) return
      void renewMedicalSpatialLease(session.leaseId, { practitionerRoleId }).catch(() => {
        if (disposed) return
        const expiredMsg = zh
          ? '三维影像租约续期失败，请重新打开会话。'
          : 'Failed to renew 3D imaging lease. Please reopen the session.'
        setFrameError(expiredMsg)
        updateStatus('failed')
        callbacksRef.current.onError?.(expiredMsg)
      })
    }, session.renewIntervalMs)

    return () => {
      disposed = true
      activeSessionId = null
      window.clearInterval(heartbeatTimer)
      window.removeEventListener('message', handleMessage)
      window.removeEventListener('pagehide', handlePageHide)
      unregisterSignOut()
      releaseOnce()
    }
  }, [
    effectiveReadOnly,
    practitionerRoleId,
    session.leaseId,
    session.origin,
    session.projectId,
    session.renewIntervalMs,
    session.segmentationRef,
    session.sessionToken,
    session.volumeRef,
    session.workspaceId,
    trustedLoopback,
    updateStatus,
    zh,
  ])

  const resolvedTitle = title ?? (
    effectiveReadOnly
      ? (zh ? '三维 MPR 阅片（只读）' : '3D MPR Viewer (Read-only)')
      : (zh ? 'Medical Spatial 三维影像工作台' : 'Medical Spatial 3D Imaging Workbench')
  )

  const viewportHeightClass = fillHeight
    ? `relative min-h-[480px] w-full flex-1 ${heightClassName ?? ''}`.trim()
    : `relative min-h-[480px] w-full ${heightClassName ?? 'h-[min(72vh,760px)]'}`.trim()

  return (
    <div
      className={fillHeight
        ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card'
        : 'flex min-w-0 flex-col overflow-hidden rounded-lg border bg-card'}
      data-testid={testId}
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{resolvedTitle}</span>
          <Badge variant={effectiveReadOnly ? 'secondary' : 'outline'}>
            {effectiveReadOnly ? (zh ? '只读' : 'Read-only') : (zh ? '科研可写' : 'Research')}
          </Badge>
          {headerBadges}
          {dirty && !effectiveReadOnly ? (
            <Badge variant="warning">{zh ? '未保存编辑' : 'Unsaved edits'}</Badge>
          ) : null}
          {status === 'ready' ? (
            <span className="inline-flex items-center gap-1 text-success" data-testid="medical-spatial-status-ready">
              <CheckIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '首帧已就绪' : 'Frame ready'}</span>
            </span>
          ) : status === 'loading' ? (
            <span className="inline-flex items-center gap-1 text-muted-foreground" role="status">
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
              <span>{zh ? '正在与本地侧车握手并渲染…' : 'Connecting to local sidecar…'}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-destructive">
              <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '视图未就绪' : 'Viewer unavailable'}</span>
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {onRetry !== undefined ? (
            <Button onClick={onRetry} size="xs" type="button" variant="outline">
              <RefreshCwIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '重新连接' : 'Reconnect'}</span>
            </Button>
          ) : null}
          {headerActions}
        </div>
      </div>

      {session.degradedMessage !== null ? (
        <div className="shrink-0 border-b px-3 py-2">
          <Alert data-testid="medical-spatial-degraded-banner">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription className="text-xs">{session.degradedMessage}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {!session.exportAllowed && !effectiveReadOnly ? (
        <div className="shrink-0 border-b px-3 py-2">
          <Alert data-testid="medical-spatial-export-policy-banner">
            <ShieldAlertIcon aria-hidden="true" />
            <AlertDescription className="text-xs">
              {zh
                ? '导出到本机文件已被部署策略关闭（local-file-export），工作台导出入口受限。'
                : 'Local file export is closed by deployment policy (local-file-export).'}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {frameError !== null ? (
        <div className="shrink-0 border-b px-3 py-2">
          <Alert data-testid="medical-spatial-frame-error" variant="destructive">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription className="text-xs">{frameError}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      <div className={viewportHeightClass} data-testid={`${testId}-viewport`}>
        <SectionErrorBoundary
          className="size-full"
          description={zh
            ? '三维影像视图出现异常，不影响核心诊疗与文字报告阅读。'
            : 'The 3D imaging viewport encountered an error. Clinical records remain accessible.'}
          locale={locale}
          resetKey={`${session.leaseId}:${session.projectId}`}
          sectionLabel={resolvedTitle}
          testId="medical-spatial-error-boundary"
          variant="panel"
        >
          {!trustedLoopback || invalidated ? (
            <div className="flex size-full items-center justify-center p-6">
              <Alert className="max-w-md" data-testid="medical-spatial-untrusted-alert" variant="destructive">
                <ShieldAlertIcon aria-hidden="true" />
                <AlertTitle>
                  {invalidated
                    ? (zh ? '会话已释放' : 'Session released')
                    : (zh ? '已阻止非本机回环地址' : 'Blocked non-loopback origin')}
                </AlertTitle>
                <AlertDescription className="text-xs">
                  {invalidated
                    ? (zh ? '当前登录状态已结束，三维影像嵌入会话已销毁。' : 'Your session ended and the embedded viewer was torn down.')
                    : (zh ? '三维影像侧车地址不符合 127.0.0.1 本机回环约束，已拒绝加载。' : 'Sidecar URL failed strict 127.0.0.1 loopback validation and was blocked.')}
                </AlertDescription>
              </Alert>
            </div>
          ) : (
            <iframe
              className="block size-full border-0 bg-background"
              data-agent-hidden="true"
              data-testid="medical-spatial-iframe"
              key={session.leaseId}
              ref={iframeRef}
              referrerPolicy="no-referrer"
              src={iframeSrc}
              title={resolvedTitle}
            />
          )}
        </SectionErrorBoundary>
      </div>
    </div>
  )
}
