import type { MedicalSpatialSessionResponse } from '@clinmesh/contracts/medical-spatial'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { AlertTriangleIcon, LoaderCircleIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { MedicalSpatialClinicalViewerProps } from '../../shell/plugin-contracts.ts'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import {
  ClinicalAiAdvisoryQuadrant,
  useClinicalAiAdvisory,
} from './components/clinical-ai-advisory-quadrant.tsx'
import { NativeMprViewer } from './components/native-mpr-viewer.tsx'
import { MedicalSpatialCoreClient } from './core/core-client.ts'
import {
  parseArtifactRefString,
  voxelToWorldLPS,
  type Vec3,
} from './core/mpr-geometry.ts'
import { NativeVolumeStore } from './core/volume-store.ts'
import {
  createMedicalSpatialStudySession,
  releaseMedicalSpatialLease,
  useMedicalSpatialLeaseLifecycle,
} from './medical-spatial-api.ts'

interface BoundClinicalSession {
  readonly generation: number
  readonly session: MedicalSpatialSessionResponse
}

function ClinicalNativeMprHost({
  locale,
  studyId,
  session,
  writeAllowed,
  onFrameShown,
  onRetry,
  onFallbackTo2d,
  onOpenWorkbench,
}: {
  readonly locale: 'zh-CN' | 'en-US'
  readonly studyId: string
  readonly session: MedicalSpatialSessionResponse
  readonly writeAllowed: boolean
  readonly onFrameShown: () => void
  readonly onRetry: () => void
  readonly onFallbackTo2d?: (() => void) | undefined
  readonly onOpenWorkbench?: (() => void) | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [frameReady, setFrameReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [crosshairVoxel, setCrosshairVoxel] = useState<[number, number, number] | null>(null)

  const { invalidated, renewError } = useMedicalSpatialLeaseLifecycle({ session })

  const volumeRef = useMemo(() => parseArtifactRefString(session.volumeRef), [session.volumeRef])
  const client = useMemo(
    () => new MedicalSpatialCoreClient({
      coreProxyBasePath: session.coreProxyBasePath,
      workspaceId: session.workspaceId,
    }),
    [session.coreProxyBasePath, session.workspaceId],
  )
  const store = useMemo(() => {
    if (!volumeRef) return null
    return new NativeVolumeStore({
      client,
      projectId: session.projectId,
      volumeRef,
    })
  }, [client, session.projectId, volumeRef])

  const storeSnapshot = useSyncExternalStore(
    useCallback(cb => (store ? store.subscribe(cb) : () => {}), [store]),
    useCallback(() => (store ? store.getSnapshot() : null), [store]),
    useCallback(() => (store ? store.getSnapshot() : null), [store]),
  )

  useEffect(() => {
    setFrameReady(false)
    setLoadError(null)
    if (!store) {
      setLoadError(zh ? '临床三维检查缺少有效体数据引用。' : 'Missing valid volume reference for clinical 3D study.')
      return
    }
    const unsubscribe = store.subscribe(() => {
      const snap = store.getSnapshot()
      if (snap.error) {
        setLoadError(snap.error.message)
      }
    })
    void store.startHydration(0.5)
    return () => {
      unsubscribe()
      store.dispose()
    }
  }, [store, zh])

  const gridDims = storeSnapshot?.descriptor?.grid.dimensionsXYZ ?? null
  const advisoryState = useClinicalAiAdvisory({
    locale,
    studyId,
    store,
    gridDims,
    writeAllowed,
  })

  const handleFirstFrame = useCallback(() => {
    setFrameReady(true)
    onFrameShown()
  }, [onFrameShown])

  const crosshairLps = useMemo<Vec3 | null>(() => {
    const grid = storeSnapshot?.descriptor?.grid
    if (!grid || !crosshairVoxel) return null
    return voxelToWorldLPS(grid, crosshairVoxel)
  }, [crosshairVoxel, storeSnapshot?.descriptor?.grid])

  const fourthQuadrantContent = useMemo(
    () => (
      <ClinicalAiAdvisoryQuadrant
        crosshairLps={crosshairLps}
        grid={storeSnapshot?.descriptor?.grid ?? null}
        hydratedSlices={storeSnapshot?.hydratedSlices ?? 0}
        intensityUnit={storeSnapshot?.descriptor?.intensityUnit}
        locale={locale}
        modality={storeSnapshot?.descriptor?.modality}
        onOpenWorkbench={onOpenWorkbench}
        state={advisoryState}
        totalSlices={storeSnapshot?.totalSlices ?? 0}
        writeAllowed={writeAllowed}
      />
    ),
    [
      advisoryState,
      crosshairLps,
      locale,
      onOpenWorkbench,
      storeSnapshot?.descriptor?.grid,
      storeSnapshot?.descriptor?.intensityUnit,
      storeSnapshot?.descriptor?.modality,
      storeSnapshot?.hydratedSlices,
      storeSnapshot?.totalSlices,
      writeAllowed,
    ],
  )

  if (invalidated) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Alert className="max-w-md" data-testid="medical-spatial-session-invalidated">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertTitle>{zh ? '三维阅片会话已结束' : '3D viewer session ended'}</AlertTitle>
          <AlertDescription className="text-xs">
            {zh ? '当前登录状态已变更，三维影像租约已安全释放。' : 'Session ended and the 3D imaging lease has been released.'}
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const effectiveError = loadError ?? renewError
  if (effectiveError !== null || store === null) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Alert className="max-w-md" data-testid="medical-spatial-clinical-error" variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertTitle>{zh ? '三维 MPR 加载失败' : 'Failed to load 3D MPR'}</AlertTitle>
          <AlertDescription className="mt-2 flex flex-col gap-2 text-xs">
            <p>{effectiveError ?? (zh ? '无法读取三维体素数据。' : 'Unable to load 3D voxel data.')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={onRetry} size="xs" type="button" variant="outline">
                {zh ? '重试加载' : 'Retry'}
              </Button>
              {onFallbackTo2d !== undefined ? (
                <Button onClick={onFallbackTo2d} size="xs" type="button" variant="secondary">
                  {zh ? '切回 2D 常规阅片' : 'Switch to 2D viewer'}
                </Button>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-agent-hidden="true"
      data-testid="medical-spatial-clinical-viewer"
    >
      {frameReady ? (
        <span className="sr-only" data-testid="medical-spatial-status-ready">
          {zh ? '三维首帧已就绪' : '3D first frame ready'}
        </span>
      ) : null}
      <SectionErrorBoundary
        className="flex min-h-0 flex-1 flex-col"
        description={zh
          ? '三维影像渲染出现异常，不影响核心诊疗与文字报告阅读。'
          : '3D rendering encountered an error. Text reports remain accessible.'}
        locale={locale}
        resetKey={`${session.leaseId}:${session.projectId}`}
        sectionLabel={zh ? '胸部 CT 三维 MPR' : 'Chest CT 3D MPR'}
        testId="medical-spatial-error-boundary"
        variant="panel"
      >
        <NativeMprViewer
          contourOnlyOverride
          fourthQuadrantContent={fourthQuadrantContent}
          locale={locale}
          onCrosshairChange={setCrosshairVoxel}
          onFirstFrame={handleFirstFrame}
          readOnly
          segmentationRef={advisoryState.overlayContours ? advisoryState.advisorySegRef : null}
          segments={advisoryState.advisorySegmentOverlays}
          showSurface3d={advisoryState.advisorySurfaceLayers.length > 0}
          store={store}
          surfaceLayers={advisoryState.advisorySurfaceLayers}
        />
      </SectionErrorBoundary>
    </div>
  )
}

/**
 * 临床放射只读三维 MPR 原生阅片容器（零 iframe、零嵌套顶栏）：
 * - 硬编码 `readOnly = true`，服务端 Core 同样独立执行只读权限与 HTTP 403 写入拒绝；
 * - 绑定单调递增授权代次 `generation` 与 `scopeKey + studyId`，切病例/切岗/Epoch 变更/关窗/退登时立即中止在途请求并销毁旧体数据缓存与租约；
 * - 仅在当前活跃挂载真实绘制出首张轴位 CT 体素切片到 `<canvas>` 后触发一次 `onFrameShown()`，彻底隔离迟到事件。
 */
export function MedicalSpatialClinicalViewer({
  locale,
  studyId,
  scopeKey,
  writeAllowed = false,
  onFrameShown,
  onFallbackTo2d,
  onOpenWorkbench,
  onStatusChange,
}: MedicalSpatialClinicalViewerProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)

  const [boundSession, setBoundSession] = useState<BoundClinicalSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [slowLoading, setSlowLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)

  const generationRef = useRef(0)
  const firedGenerationRef = useRef<number | null>(null)
  const callbacksRef = useRef({ onFrameShown, onStatusChange })
  callbacksRef.current = { onFrameShown, onStatusChange }

  useEffect(() => {
    const currentGeneration = generationRef.current + 1
    generationRef.current = currentGeneration
    firedGenerationRef.current = null

    const controller = new AbortController()

    setBoundSession(null)
    setErrorMessage(null)
    setLoading(true)
    setSlowLoading(false)
    callbacksRef.current.onStatusChange?.('loading')

    const slowTimer = window.setTimeout(() => {
      if (!controller.signal.aborted && generationRef.current === currentGeneration) {
        setSlowLoading(true)
      }
    }, 1_500)

    void createMedicalSpatialStudySession(studyId, { signal: controller.signal })
      .then((created) => {
        window.clearTimeout(slowTimer)
        if (controller.signal.aborted || generationRef.current !== currentGeneration) {
          void releaseMedicalSpatialLease(created.leaseId, { keepalive: true }).catch(() => undefined)
          return
        }
        // Hard fail-closed assertion: clinical viewer never accepts a writable session.
        if (!created.readOnly) {
          void releaseMedicalSpatialLease(created.leaseId, { keepalive: true }).catch(() => undefined)
          setErrorMessage(zh ? '三维阅片会话未处于只读模式，已拒绝加载。' : 'Refused non-read-only clinical 3D session.')
          setLoading(false)
          callbacksRef.current.onStatusChange?.('failed')
          return
        }
        setBoundSession({ generation: currentGeneration, session: created })
        setLoading(false)
      })
      .catch((error: unknown) => {
        window.clearTimeout(slowTimer)
        if (controller.signal.aborted || generationRef.current !== currentGeneration) {
          return
        }
        setBoundSession(null)
        setLoading(false)
        const normalizedError = error instanceof Error ? error : new Error(String(error))
        setErrorMessage(getWorkspaceErrorMessage(normalizedError, messages))
        callbacksRef.current.onStatusChange?.('degraded')
      })

    return () => {
      // Advance generation immediately so any late frameShown or in-flight response is dropped.
      window.clearTimeout(slowTimer)
      generationRef.current += 1
      controller.abort()
    }
  }, [messages, retryNonce, scopeKey, studyId, zh])

  const handleFrameShown = useCallback((expectedGeneration: number) => {
    if (generationRef.current !== expectedGeneration) return
    if (firedGenerationRef.current === expectedGeneration) return
    firedGenerationRef.current = expectedGeneration
    callbacksRef.current.onStatusChange?.('ready')
    callbacksRef.current.onFrameShown?.()
  }, [])

  const handleRetry = useCallback(() => {
    setRetryNonce(current => current + 1)
  }, [])

  if (loading) {
    return (
      <div
        className="flex h-full min-h-64 flex-col items-center justify-center gap-2 bg-muted/20 p-6 text-center text-sm text-muted-foreground"
        data-testid="medical-spatial-clinical-loading"
        role="status"
      >
        <LoaderCircleIcon aria-hidden="true" className="size-5 animate-spin" />
        <span>
          {zh
            ? '正在加载胸部 CT 三维视图…'
            : 'Loading 3D chest CT viewer…'}
        </span>
        {slowLoading ? (
          <span
            className="max-w-md text-xs text-muted-foreground/80"
            data-testid="medical-spatial-clinical-cold-hint"
          >
            {zh
              ? '首次加载需重建三维体数据（约 15 秒），完成后后续打开与重置演示均可秒开。'
              : 'First-time 3D volume reconstruction takes ~15s; subsequent opens load instantly from cache.'}
          </span>
        ) : null}
      </div>
    )
  }

  if (errorMessage !== null || boundSession === null) {
    return (
      <div className="p-3">
        <Alert data-testid="medical-spatial-clinical-unavailable" variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertTitle>
            {zh ? '三维 MPR（只读）暂不可用' : '3D MPR (Read-only) is currently unavailable'}
          </AlertTitle>
          <AlertDescription className="mt-2 flex flex-col gap-2 text-xs">
            <p>{errorMessage ?? (zh ? '报告全文仍可阅读；成功显示影像首帧后才能确认已阅。' : 'The text report remains readable; an image frame must display before acknowledgement.')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={handleRetry} size="xs" type="button" variant="outline">
                {zh ? '重试三维阅片' : 'Retry 3D MPR'}
              </Button>
              {onFallbackTo2d !== undefined ? (
                <Button
                  data-testid="medical-spatial-fallback-2d-btn"
                  onClick={onFallbackTo2d}
                  size="xs"
                  type="button"
                  variant="secondary"
                >
                  {zh ? '切回 2D 常规阅片' : 'Switch back to 2D viewer'}
                </Button>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const boundGen = boundSession.generation
  return (
    <ClinicalNativeMprHost
      key={`${scopeKey}:${studyId}:${boundSession.session.leaseId}`}
      locale={locale}
      onFallbackTo2d={onFallbackTo2d}
      onFrameShown={() => handleFrameShown(boundGen)}
      onOpenWorkbench={onOpenWorkbench}
      onRetry={handleRetry}
      session={boundSession.session}
      studyId={studyId}
      writeAllowed={writeAllowed}
    />
  )
}
