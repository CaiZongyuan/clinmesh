import type { SessionContext } from '@clinmesh/contracts/his'
import type { MedicalSpatialSessionResponse } from '@clinmesh/contracts/medical-spatial'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  AlertTriangleIcon,
  BoxIcon,
  InfoIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SquareIcon,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isModuleDisabledError } from '../../shell/module-availability.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  createMedicalSpatialResearchSession,
  getMedicalSpatialStatus,
  medicalSpatialQueryKeys,
  releaseMedicalSpatialLease,
} from './medical-spatial-api.ts'
import { MedicalSpatialFrame } from './medical-spatial-frame.tsx'

export interface MedicalSpatialWorkbenchProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
}

export function MedicalSpatialWorkbench({
  locale,
  session,
}: MedicalSpatialWorkbenchProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const scopeKey = `${session.user.id}:${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId}`

  const [activeSession, setActiveSession] = useState<MedicalSpatialSessionResponse | null>(null)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const generationRef = useRef(0)
  const activeSessionRef = useRef<MedicalSpatialSessionResponse | null>(null)
  activeSessionRef.current = activeSession

  const statusQuery = useQuery({
    queryKey: [...medicalSpatialQueryKeys.status, scopeKey],
    queryFn: ({ signal }) => getMedicalSpatialStatus(signal, session.actor.practitionerRoleId),
    retry: false,
  })

  const releaseActiveSession = useCallback(() => {
    const previous = activeSessionRef.current
    if (previous === null) return
    activeSessionRef.current = null
    setActiveSession(null)
    void releaseMedicalSpatialLease(previous.leaseId, {
      keepalive: true,
      practitionerRoleId: session.actor.practitionerRoleId,
    }).catch(() => undefined)
  }, [session.actor.practitionerRoleId])

  // Destroy active iframe & release lease immediately whenever user, workspace, epoch, or role changes.
  useEffect(() => {
    generationRef.current += 1
    releaseActiveSession()
    setSessionError(null)
  }, [releaseActiveSession, scopeKey])

  const openMutation = useMutation({
    mutationFn: async (input: { readonly readOnly: boolean; readonly generation: number }) => {
      const created = await createMedicalSpatialResearchSession(
        { readOnly: input.readOnly },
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
    },
    onError: (error) => {
      setSessionError(getWorkspaceErrorMessage(error, messages))
    },
  })

  const launchWorkbench = useCallback((readOnly: boolean) => {
    releaseActiveSession()
    const nextGeneration = generationRef.current + 1
    generationRef.current = nextGeneration
    openMutation.mutate({ readOnly, generation: nextGeneration })
  }, [openMutation, releaseActiveSession])

  const stopWorkbench = useCallback(() => {
    generationRef.current += 1
    releaseActiveSession()
  }, [releaseActiveSession])

  const statusData = statusQuery.data
  const disabledByServer = statusQuery.isError && isModuleDisabledError(statusQuery.error)

  const runtimeStatusBadges = statusData !== undefined ? (
    <>
      <Badge variant={statusData.state === 'ready' ? 'success' : statusData.state === 'degraded' ? 'warning' : 'destructive'}>
        {statusData.state === 'ready'
          ? (zh ? '运行时就绪' : 'Runtime ready')
          : statusData.state === 'degraded'
            ? (zh ? '降级运行' : 'Degraded')
            : (zh ? '未配置外部运行时' : 'Runtime unavailable')}
      </Badge>
      <Badge variant={statusData.pythonWorkerAvailable ? 'outline' : 'warning'}>
        {statusData.pythonWorkerAvailable
          ? (zh ? 'Python 3.12 Worker 就绪' : 'Python 3.12 Worker ready')
          : (zh ? 'Python Worker 缺失/降级' : 'Python Worker missing')}
      </Badge>
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-success" />
        <span>
          {zh
            ? `活跃租约 ${statusData.activeLeaseCount} · 零像素智能体隔离`
            : `Active leases: ${statusData.activeLeaseCount} · Zero-pixel agent isolation`}
        </span>
      </span>
    </>
  ) : null

  return (
    <div
      className={activeSession === null
        ? 'flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto'
        : 'flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden'}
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
                    {zh ? '影像空间工作台（Medical Spatial）' : 'Medical Spatial 3D Imaging Workbench'}
                  </CardTitle>
                  <Badge variant="outline">{zh ? 'Zone 2 隔离' : 'Zone 2 Isolated'}</Badge>
                  <Badge variant="secondary">{zh ? '内置助手关闭' : 'Built-in Assistant OFF'}</Badge>
                </div>
                <CardDescription className="text-xs">
                  {zh
                    ? '通过本机受管回环侧车提供 DICOM / NIfTI 三维浏览、交互式笔刷分割、3D 表面重建与定量体积测量；工作空间独立存放于 `.data/medical-spatial/`，不写入业务库。'
                    : 'Managed local loopback sidecar for 3D DICOM/NIfTI exploration, interactive segmentation, 3D surface reconstruction, and volumetric measurement, isolated under `.data/medical-spatial/`.'}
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
                  <span>{zh ? '刷新状态' : 'Refresh status'}</span>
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
                      ? (zh ? '正在启动侧车…' : 'Starting sidecar…')
                      : statusData?.writeAllowed === false
                        ? (zh ? '以只读模式打开工作台' : 'Open read-only workbench')
                        : (zh ? '打开三维影像工作台' : 'Launch 3D Workbench')}
                  </span>
                </Button>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {statusQuery.isLoading ? (
              <Skeleton className="h-20 w-full" />
            ) : disabledByServer ? (
              <Alert data-testid="medical-spatial-disabled-alert">
                <InfoIcon aria-hidden="true" />
                <AlertTitle>{zh ? 'Medical Spatial 插件未启用' : 'Medical Spatial plugin is disabled'}</AlertTitle>
                <AlertDescription className="text-xs">
                  {zh
                    ? '请在「设置 → 模块与数据包」中启用 `medical-spatial` 可选插件并重启服务。'
                    : 'Enable the optional `medical-spatial` plugin in Settings → Modules & Data Packs and restart.'}
                </AlertDescription>
              </Alert>
            ) : statusQuery.isError ? (
              <Alert data-testid="medical-spatial-status-error" variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>{zh ? '无法读取侧车状态' : 'Unable to check sidecar status'}</AlertTitle>
                <AlertDescription className="text-xs">
                  {getWorkspaceErrorMessage(statusQuery.error, messages)}
                </AlertDescription>
              </Alert>
            ) : statusData !== undefined ? (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {runtimeStatusBadges}
                </div>

                {statusData.degradedMessage !== null ? (
                  <Alert
                    data-testid="medical-spatial-workbench-degraded-alert"
                    variant={statusData.available ? 'default' : 'destructive'}
                  >
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertTitle>
                      {statusData.available
                        ? (zh ? '三维影像工作台处于降级状态' : '3D imaging workbench is running in degraded mode')
                        : (zh ? '三维影像外部运行时未就绪' : 'External Medical Spatial runtime is not ready')}
                    </AlertTitle>
                    <AlertDescription className="text-xs">{statusData.degradedMessage}</AlertDescription>
                  </Alert>
                ) : null}
              </>
            ) : null}

            {sessionError !== null ? (
              <Alert data-testid="medical-spatial-session-error" variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>{zh ? '无法建立三维影像会话' : 'Failed to start 3D imaging session'}</AlertTitle>
                <AlertDescription className="text-xs">{sessionError}</AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
        </Card>
      ) : (
        <>
          {sessionError !== null ? (
            <Alert className="shrink-0" data-testid="medical-spatial-session-error" variant="destructive">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertTitle>{zh ? '无法建立三维影像会话' : 'Failed to start 3D imaging session'}</AlertTitle>
              <AlertDescription className="text-xs">{sessionError}</AlertDescription>
            </Alert>
          ) : null}
          <MedicalSpatialFrame
            fillHeight
            headerActions={(
              <>
                <Button
                  disabled={statusQuery.isFetching}
                  onClick={() => void statusQuery.refetch()}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  <RefreshCwIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '刷新状态' : 'Refresh'}</span>
                </Button>
                <Button
                  agentResponsibility
                  data-testid="medical-spatial-stop-btn"
                  onClick={stopWorkbench}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <SquareIcon aria-hidden="true" className="size-3" />
                  <span>{zh ? '关闭并释放租约' : 'Close & release lease'}</span>
                </Button>
              </>
            )}
            headerBadges={(
              <>
                <Badge variant="outline">{zh ? 'Zone 2 隔离' : 'Zone 2 Isolated'}</Badge>
                <Badge variant="secondary">{zh ? '内置助手关闭' : 'Built-in Assistant OFF'}</Badge>
                {runtimeStatusBadges}
              </>
            )}
            key={`${scopeKey}:${activeSession.leaseId}`}
            locale={locale}
            onRetry={() => launchWorkbench(activeSession.readOnly)}
            practitionerRoleId={session.actor.practitionerRoleId}
            readOnly={activeSession.readOnly}
            session={activeSession}
            testId="medical-spatial-research-frame"
          />
        </>
      )}
    </div>
  )
}
