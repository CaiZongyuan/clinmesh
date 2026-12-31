import type { SessionContext } from '@clinmesh/contracts/his'
import type { MedicalSpatialSessionResponse, MedicalSpatialStatusResponse } from '@clinmesh/contracts/medical-spatial'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  BoxIcon,
  InfoIcon,
  LoaderCircleIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  SquareIcon,
  WrenchIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  consumePendingMedicalSpatialHandoff,
  getMedicalSpatialSessionScopeKey,
  usePendingMedicalSpatialHandoff,
  type MedicalSpatialWorkbenchHandoffTarget,
} from '../../shell/medical-spatial-handoff.ts'
import { isModuleDisabledError } from '../../shell/module-availability.ts'
import {
  useHasWorkspaceHeaderSlots,
  WorkspaceHeaderActions,
  WorkspaceHeaderPatient,
} from '../../shell/workspace-card-layout.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { MedicalSpatialCoreClient } from './core/core-client.ts'
import {
  createMedicalSpatialResearchSession,
  getMedicalSpatialStatus,
  medicalSpatialQueryKeys,
  releaseMedicalSpatialLease,
  useMedicalSpatialLeaseLifecycle,
} from './medical-spatial-api.ts'
import { ResearchWorkbench } from './workbench/research-workbench.tsx'

export interface MedicalSpatialWorkbenchProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly headerActive?: boolean | undefined
}

function TechnicalDetailsPopover({
  locale,
  statusData,
  isFetching,
  onRefresh,
  compact = false,
}: {
  readonly locale: WorkspaceLocale
  readonly statusData: MedicalSpatialStatusResponse
  readonly isFetching: boolean
  readonly onRefresh: () => void
  readonly compact?: boolean | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  return (
    <Popover>
      <PopoverTrigger
        render={
          compact ? (
            <Button
              aria-label={zh ? '查看连接与技术详情' : 'View connection & technical details'}
              className="size-6 text-muted-foreground"
              data-testid="medical-spatial-tech-details-btn"
              size="icon-xs"
              title={zh ? '连接与技术详情' : 'Technical details'}
              type="button"
              variant="ghost"
            />
          ) : (
            <Button
              className="text-muted-foreground"
              data-testid="medical-spatial-tech-details-btn"
              size="xs"
              type="button"
              variant="ghost"
            />
          )
        }
      >
        <InfoIcon aria-hidden="true" className="size-3.5" />
        {compact ? null : <span>{zh ? '技术详情' : 'Details'}</span>}
      </PopoverTrigger>
      <PopoverContent
        align={compact ? 'start' : 'end'}
        className="w-80 space-y-2.5 p-3 text-xs"
        data-testid="medical-spatial-tech-details-popover"
      >
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle className="text-xs font-semibold">
            {zh ? '三维影像引擎详情' : '3D Imaging Engine Details'}
          </PopoverTitle>
          <Button
            disabled={isFetching}
            onClick={onRefresh}
            size="xs"
            type="button"
            variant="ghost"
          >
            <RefreshCwIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '刷新状态' : 'Refresh'}</span>
          </Button>
        </div>
        <dl className="space-y-1.5 text-muted-foreground">
          <div className="flex items-center justify-between gap-2">
            <dt>{zh ? '引擎状态' : 'Runtime'}</dt>
            <dd className="font-medium text-foreground">
              {statusData.state === 'ready'
                ? (zh ? '已就绪' : 'Ready')
                : statusData.state === 'degraded'
                  ? (zh ? '部分功能降级' : 'Degraded')
                  : (zh ? '未配置' : 'Unavailable')}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt>{zh ? 'Python 计算引擎' : 'Python Engine'}</dt>
            <dd className="font-medium text-foreground">
              {statusData.pythonWorkerAvailable
                ? (zh ? 'Python 3.12 就绪' : 'Python 3.12 ready')
                : (zh ? '未就绪 / 降级' : 'Unavailable')}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt>{zh ? '当前活跃会话' : 'Active sessions'}</dt>
            <dd className="font-medium tabular-nums text-foreground">{statusData.activeLeaseCount}</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt>{zh ? '本机文件导出' : 'Local export'}</dt>
            <dd className="font-medium text-foreground">
              {statusData.exportAllowed ? (zh ? '允许' : 'Allowed') : (zh ? '策略受限' : 'Restricted')}
            </dd>
          </div>
        </dl>
        <p className="border-t pt-2 leading-relaxed text-muted-foreground">
          {zh
            ? '科研影像与标注仅独立保存于本机工作空间，不写入临床病历库；影像像素不对智能体开放。'
            : 'Research volumes and annotations are isolated locally and never written to clinical records; imaging pixels are never exposed to AI agents.'}
        </p>
      </PopoverContent>
    </Popover>
  )
}

function ActiveNativeWorkbenchHost({
  headerActive,
  locale,
  spatialSession,
  practitionerRoleId,
  statusData,
  isStatusFetching,
  pendingHandoff,
  onConsumeHandoff,
  onRefreshStatus,
  onReconnect,
  onClose,
}: {
  readonly headerActive: boolean
  readonly locale: WorkspaceLocale
  readonly spatialSession: MedicalSpatialSessionResponse
  readonly practitionerRoleId?: string | null | undefined
  readonly statusData: MedicalSpatialStatusResponse | undefined
  readonly isStatusFetching: boolean
  readonly pendingHandoff: MedicalSpatialWorkbenchHandoffTarget | null
  readonly onConsumeHandoff: (nonce: number) => void
  readonly onRefreshStatus: () => void
  readonly onReconnect: () => void
  readonly onClose: () => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const hasShellHeader = useHasWorkspaceHeaderSlots()
  const [dirty, setDirty] = useState(false)
  const [recoveringWorker, setRecoveringWorker] = useState(false)
  const [recoverFeedback, setRecoverFeedback] = useState<{ readonly tone: 'info' | 'error'; readonly text: string } | null>(null)
  const { invalidated, renewError } = useMedicalSpatialLeaseLifecycle({
    session: spatialSession,
    practitionerRoleId,
  })
  const client = useMemo(
    () => new MedicalSpatialCoreClient({
      coreProxyBasePath: spatialSession.coreProxyBasePath,
      workspaceId: spatialSession.workspaceId,
      practitionerRoleId,
    }),
    [practitionerRoleId, spatialSession.coreProxyBasePath, spatialSession.workspaceId],
  )
  const healthQuery = useQuery({
    queryKey: ['medical-spatial-core-health', spatialSession.leaseId],
    queryFn: ({ signal }) => client.getHealth(signal),
    retry: false,
    enabled: !invalidated,
  })

  const handleRecoverWorker = useCallback(async () => {
    setRecoveringWorker(true)
    setRecoverFeedback(null)
    try {
      await client.recoverWorker()
      await healthQuery.refetch()
      onRefreshStatus()
      setRecoverFeedback({
        tone: 'info',
        text: zh ? '已触发 Python 三维计算引擎恢复并刷新状态。' : 'Triggered Python Spatial Worker recovery and refreshed status.',
      })
    } catch (error) {
      setRecoverFeedback({
        tone: 'error',
        text: error instanceof Error ? error.message : (zh ? '恢复计算引擎失败，请尝试重新连接。' : 'Failed to recover worker; try reconnecting.'),
      })
    } finally {
      setRecoveringWorker(false)
    }
  }, [client, healthQuery, onRefreshStatus, zh])

  const statusMeta = (
    <>
      <Badge variant={spatialSession.readOnly ? 'secondary' : 'outline'}>
        {spatialSession.readOnly ? (zh ? '只读' : 'Read-only') : (zh ? '科研模式' : 'Research')}
      </Badge>
      {dirty && !spatialSession.readOnly ? (
        <Badge variant="warning">{zh ? '未保存编辑' : 'Unsaved edits'}</Badge>
      ) : null}
      {healthQuery.isSuccess && !invalidated ? (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-success" data-testid="medical-spatial-status-ready">
          <span aria-hidden="true" className="size-2 rounded-full bg-success" />
          <span>{zh ? '已连接' : 'Connected'}</span>
        </span>
      ) : healthQuery.isLoading ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground" role="status">
          <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
          <span>{zh ? '正在连接核心服务…' : 'Connecting to Core…'}</span>
        </span>
      ) : (
        <span className="inline-flex shrink-0 items-center gap-1 text-destructive">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
          <span>{zh ? '连接不可用' : 'Unavailable'}</span>
        </span>
      )}
      {statusData !== undefined ? (
        <TechnicalDetailsPopover
          compact
          isFetching={isStatusFetching}
          locale={locale}
          onRefresh={onRefreshStatus}
          statusData={statusData}
        />
      ) : null}
    </>
  )

  const actionControls = (
    <>
      <Button
        agentResponsibility
        data-testid="medical-spatial-recover-worker-btn"
        disabled={recoveringWorker || invalidated}
        onClick={() => void handleRecoverWorker()}
        size="xs"
        title={zh ? '恢复或拉起本地 Python 三维计算引擎' : 'Recover local Python Spatial Worker'}
        type="button"
        variant="ghost"
      >
        {recoveringWorker ? (
          <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
        ) : (
          <WrenchIcon aria-hidden="true" className="size-3" />
        )}
        <span>{zh ? '恢复引擎' : 'Recover'}</span>
      </Button>
      <Button
        agentResponsibility
        data-testid="medical-spatial-reconnect-btn"
        onClick={onReconnect}
        size="xs"
        type="button"
        variant="outline"
      >
        <RefreshCwIcon aria-hidden="true" className="size-3" />
        <span>{zh ? '重新连接' : 'Reconnect'}</span>
      </Button>
      <Button
        agentResponsibility
        data-testid="medical-spatial-stop-btn"
        onClick={onClose}
        size="xs"
        type="button"
        variant="outline"
      >
        <SquareIcon aria-hidden="true" className="size-3" />
        <span>{zh ? '关闭工作台' : 'Close'}</span>
      </Button>
    </>
  )

  return (
    <div
      className={hasShellHeader
        ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card'
        : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card'}
      data-agent-hidden="true"
      data-testid="medical-spatial-native-workbench"
    >
      {hasShellHeader ? (
        headerActive ? (
          <>
            <WorkspaceHeaderPatient>
              <div className="flex min-w-0 items-center gap-2 text-xs" data-testid="medical-spatial-header-meta">
                {statusMeta}
              </div>
            </WorkspaceHeaderPatient>
            <WorkspaceHeaderActions>
              <div className="flex shrink-0 items-center gap-1.5" data-testid="medical-spatial-header-actions">
                {actionControls}
              </div>
            </WorkspaceHeaderActions>
          </>
        ) : null
      ) : (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs"
          data-testid="medical-spatial-inline-header"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {zh ? '医疗三维影像工作台' : '3D Imaging Workbench'}
            </span>
            {statusMeta}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {actionControls}
          </div>
        </div>
      )}

      {!spatialSession.exportAllowed && !spatialSession.readOnly ? (
        <div className="shrink-0 border-b px-3 py-2">
          <Alert data-testid="medical-spatial-export-policy-banner">
            <ShieldAlertIcon aria-hidden="true" />
            <AlertDescription className="text-xs">
              {zh
                ? '当前策略未开放导出到本机文件，工作台导出功能受限。'
                : 'Local file export is currently restricted by deployment policy.'}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {renewError !== null ? (
        <div className="shrink-0 border-b px-3 py-2">
          <Alert variant="destructive">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription className="text-xs">{renewError}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {recoverFeedback !== null ? (
        <div className="shrink-0 border-b px-3 py-2">
          <Alert data-testid="medical-spatial-recover-feedback" variant={recoverFeedback.tone === 'error' ? 'destructive' : 'default'}>
            {recoverFeedback.tone === 'error' ? <AlertTriangleIcon aria-hidden="true" /> : <InfoIcon aria-hidden="true" />}
            <AlertDescription className="flex items-center justify-between gap-2 text-xs">
              <span>{recoverFeedback.text}</span>
              <Button onClick={() => setRecoverFeedback(null)} size="xs" type="button" variant="ghost">
                {zh ? '关闭' : 'Dismiss'}
              </Button>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {invalidated ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          {zh ? '会话已结束，三维影像租约已安全释放。' : 'Session ended and lease released.'}
        </div>
      ) : (
        <ResearchWorkbench
          client={client}
          locale={locale}
          onConsumeHandoff={onConsumeHandoff}
          onDirtyChange={setDirty}
          pendingHandoff={pendingHandoff}
          readOnly={spatialSession.readOnly}
          spatialSession={spatialSession}
        />
      )}
    </div>
  )
}

export function MedicalSpatialWorkbench({
  headerActive = true,
  locale,
  session,
}: MedicalSpatialWorkbenchProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const scopeKey = `${session.user.id}:${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId}`
  const sessionScopeKey = getMedicalSpatialSessionScopeKey(session)
  const pendingHandoff = usePendingMedicalSpatialHandoff(sessionScopeKey)

  const [activeSession, setActiveSession] = useState<MedicalSpatialSessionResponse | null>(null)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const generationRef = useRef(0)
  const autoLaunchedHandoffNonceRef = useRef<number | null>(null)
  const activeSessionRef = useRef<MedicalSpatialSessionResponse | null>(null)
  activeSessionRef.current = activeSession

  const statusQuery = useQuery({
    queryKey: [...medicalSpatialQueryKeys.status, scopeKey],
    queryFn: ({ signal }) => getMedicalSpatialStatus(signal, session.actor.practitionerRoleId),
    retry: false,
  })
  const refetchStatusRef = useRef(statusQuery.refetch)
  refetchStatusRef.current = statusQuery.refetch

  const releaseActiveSession = useCallback(() => {
    const previous = activeSessionRef.current
    if (previous === null) return
    activeSessionRef.current = null
    setActiveSession(null)
    void releaseMedicalSpatialLease(previous.leaseId, {
      keepalive: true,
      practitionerRoleId: session.actor.practitionerRoleId,
    })
      .then(() => {
        void refetchStatusRef.current()
      })
      .catch(() => undefined)
  }, [session.actor.practitionerRoleId])

  useEffect(() => {
    generationRef.current += 1
    releaseActiveSession()
    setSessionError(null)
  }, [releaseActiveSession, scopeKey])

  const openMutation = useMutation({
    mutationFn: async (input: { readonly readOnly: boolean; readonly forceReconnect?: boolean | undefined; readonly generation: number }) => {
      const created = await createMedicalSpatialResearchSession(
        {
          readOnly: input.readOnly,
          ...(input.forceReconnect === true ? { forceReconnect: true } : {}),
        },
        { practitionerRoleId: session.actor.practitionerRoleId },
      )
      return { created, generation: input.generation }
    },
    onMutate: () => {
      setSessionError(null)
    },
    onSuccess: ({ created, generation }) => {
      if (generation !== generationRef.current) {
        void releaseMedicalSpatialLease(created.leaseId, {
          keepalive: true,
          practitionerRoleId: session.actor.practitionerRoleId,
        }).catch(() => undefined)
        return
      }
      setActiveSession(created)
      void refetchStatusRef.current()
    },
    onError: (error) => {
      if (autoLaunchedHandoffNonceRef.current !== null) {
        consumePendingMedicalSpatialHandoff(autoLaunchedHandoffNonceRef.current)
      }
      setSessionError(getWorkspaceErrorMessage(error, messages))
    },
  })

  const launchWorkbench = useCallback((readOnly: boolean, forceReconnect = false) => {
    releaseActiveSession()
    const nextGeneration = generationRef.current + 1
    generationRef.current = nextGeneration
    openMutation.mutate({ readOnly, forceReconnect, generation: nextGeneration })
  }, [openMutation, releaseActiveSession])

  const stopWorkbench = useCallback(() => {
    generationRef.current += 1
    releaseActiveSession()
  }, [releaseActiveSession])

  const statusData = statusQuery.data
  const disabledByServer = statusQuery.isError && isModuleDisabledError(statusQuery.error)

  // Auto-open writable research workbench when arriving from a clinical CT report handoff.
  useEffect(() => {
    if (pendingHandoff === null) return
    if (disabledByServer || statusData?.writeAllowed === false) return
    if (activeSession !== null && !activeSession.readOnly) return
    if (openMutation.isPending) return
    if (autoLaunchedHandoffNonceRef.current === pendingHandoff.nonce) return
    autoLaunchedHandoffNonceRef.current = pendingHandoff.nonce
    launchWorkbench(false)
  }, [
    activeSession,
    disabledByServer,
    launchWorkbench,
    openMutation.isPending,
    pendingHandoff,
    statusData?.writeAllowed,
  ])

  return (
    <div
      className={activeSession === null
        ? 'flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-6'
        : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'}
      data-agent-hidden="true"
      data-testid="medical-spatial-workbench"
    >
      {activeSession === null ? (
        <Card className="mx-auto w-full max-w-5xl">
          <CardHeader className="gap-2">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <BoxIcon aria-hidden="true" className="size-4 text-info" />
                  <CardTitle className="text-base">
                    {zh ? '医疗三维影像工作台' : '3D Imaging Workbench'}
                  </CardTitle>
                </div>
                <CardDescription className="text-xs">
                  {zh
                    ? '支持 DICOM / NIfTI 三维浏览、交互式笔刷分割、3D 表面重建与体积测量；科研项目独立保存于本机，不影响临床正式病历。'
                    : 'Explore 3D DICOM/NIfTI volumes, interactive segmentation, 3D surface reconstruction, and volumetric measurement locally without modifying clinical records.'}
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={statusQuery.isFetching}
                  onClick={() => void statusQuery.refetch()}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                  <span>{zh ? '刷新状态' : 'Refresh'}</span>
                </Button>
                <Button
                  agentResponsibility
                  data-testid="medical-spatial-launch-btn"
                  disabled={openMutation.isPending || statusQuery.isLoading || !statusData?.available}
                  onClick={() => launchWorkbench(!(statusData?.writeAllowed ?? true))}
                  size="sm"
                  type="button"
                >
                  <PlayIcon aria-hidden="true" className="size-3.5" />
                  <span>
                    {openMutation.isPending
                      ? (zh ? '正在打开工作台…' : 'Opening workbench…')
                      : statusData?.writeAllowed === false
                        ? (zh ? '以只读模式打开工作台' : 'Open read-only workbench')
                        : (zh ? '打开医疗三维影像工作台' : 'Open 3D Workbench')}
                  </span>
                </Button>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {statusQuery.isLoading ? (
              <Skeleton className="h-16 w-full" />
            ) : disabledByServer ? (
              <Alert data-testid="medical-spatial-disabled-alert">
                <InfoIcon aria-hidden="true" />
                <AlertTitle>{zh ? '医疗三维影像工作台未启用' : '3D Imaging Workbench is disabled'}</AlertTitle>
                <AlertDescription className="text-xs">
                  {zh
                    ? '请在「设置 → 模块与数据包」中启用三维影像模块并重启服务。'
                    : 'Enable the 3D imaging module in Settings → Modules & Data Packs and restart.'}
                </AlertDescription>
              </Alert>
            ) : statusQuery.isError ? (
              <Alert data-testid="medical-spatial-status-error" variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>{zh ? '无法读取服务状态' : 'Unable to check service status'}</AlertTitle>
                <AlertDescription className="text-xs">
                  {getWorkspaceErrorMessage(statusQuery.error, messages)}
                </AlertDescription>
              </Alert>
            ) : statusData !== undefined ? (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge variant={statusData.state === 'ready' ? 'success' : statusData.state === 'degraded' ? 'warning' : 'destructive'}>
                    {statusData.state === 'ready'
                      ? (zh ? '服务就绪' : 'Ready')
                      : statusData.state === 'degraded'
                        ? (zh ? '部分功能降级' : 'Degraded')
                        : (zh ? '服务暂不可用' : 'Unavailable')}
                  </Badge>
                  <TechnicalDetailsPopover
                    isFetching={statusQuery.isFetching}
                    locale={locale}
                    onRefresh={() => void statusQuery.refetch()}
                    statusData={statusData}
                  />
                </div>

                {statusData.degradedMessage !== null ? (
                  <Alert
                    data-testid="medical-spatial-workbench-degraded-alert"
                    variant={statusData.available ? 'default' : 'destructive'}
                  >
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertTitle>
                      {statusData.available
                        ? (zh ? '医疗三维影像工作台当前部分功能受限' : '3D imaging workbench is running in degraded mode')
                        : (zh ? '三维影像服务尚未就绪' : '3D imaging service is not ready')}
                    </AlertTitle>
                    <AlertDescription className="text-xs">{statusData.degradedMessage}</AlertDescription>
                  </Alert>
                ) : null}
              </>
            ) : null}

            {sessionError !== null ? (
              <Alert data-testid="medical-spatial-session-error" variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>{zh ? '无法打开医疗三维影像工作台' : 'Failed to open 3D imaging workbench'}</AlertTitle>
                <AlertDescription className="text-xs">{sessionError}</AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
        </Card>
      ) : (
        <>
          {sessionError !== null ? (
            <div className="shrink-0 border-b px-3 py-2">
              <Alert data-testid="medical-spatial-session-error" variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>{zh ? '无法打开医疗三维影像工作台' : 'Failed to open 3D imaging workbench'}</AlertTitle>
                <AlertDescription className="text-xs">{sessionError}</AlertDescription>
              </Alert>
            </div>
          ) : null}
          <ActiveNativeWorkbenchHost
            headerActive={headerActive}
            isStatusFetching={statusQuery.isFetching}
            key={`${scopeKey}:${activeSession.leaseId}`}
            locale={locale}
            onClose={stopWorkbench}
            onConsumeHandoff={consumePendingMedicalSpatialHandoff}
            onReconnect={() => launchWorkbench(activeSession.readOnly, true)}
            onRefreshStatus={() => void statusQuery.refetch()}
            pendingHandoff={activeSession.readOnly ? null : pendingHandoff}
            practitionerRoleId={session.actor.practitionerRoleId}
            spatialSession={activeSession}
            statusData={statusData}
          />
        </>
      )}
    </div>
  )
}
