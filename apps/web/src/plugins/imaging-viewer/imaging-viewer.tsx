import type { ImagingSeriesView } from '@clinmesh/contracts/imaging'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { QueryClientContext, useQuery } from '@tanstack/react-query'
import { LoaderCircleIcon, SparklesIcon } from 'lucide-react'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { openMedicalSpatialWorkbenchWithHandoff } from '../../shell/medical-spatial-handoff.ts'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import type {
  ImagingViewerSlotProps,
  ImagingViewerSource,
  MedicalSpatialClinicalBridgeProbeResult,
} from '../../shell/plugin-contracts.ts'
import { MedicalSpatialClinicalViewerSlot, usePluginRegistry } from '../../shell/plugin-registry.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { imagingEngines, type ImagingEngine } from './imaging-engines.ts'

export type { ImagingViewerSource }

const UNAVAILABLE_BRIDGE_STATUS: MedicalSpatialClinicalBridgeProbeResult = {
  clinicalBridgeAvailable: false,
  writeAllowed: false,
}

function MedicalSpatialBridgeProbe({
  onStatusChange,
  scopeKey,
}: {
  readonly onStatusChange: (status: MedicalSpatialClinicalBridgeProbeResult) => void
  readonly scopeKey: string
}) {
  const registry = usePluginRegistry()
  const probeQuery = useQuery({
    queryKey: ['medical-spatial-clinical-availability', scopeKey],
    queryFn: async ({ signal }): Promise<MedicalSpatialClinicalBridgeProbeResult> => {
      const mod = await registry.loadPlugin('medical-spatial')
      if (mod === null) return UNAVAILABLE_BRIDGE_STATUS
      if (mod.probeClinicalBridgeStatus !== undefined) {
        return await mod.probeClinicalBridgeStatus(signal)
      }
      return {
        clinicalBridgeAvailable: await mod.probeClinicalBridgeAvailable(signal),
        writeAllowed: false,
      }
    },
    retry: false,
    staleTime: 15_000,
  })
  const status = probeQuery.data ?? UNAVAILABLE_BRIDGE_STATUS
  useEffect(() => {
    onStatusChange(status)
  }, [onStatusChange, status])
  return null
}

/**
 * 阅片外壳：检查与序列导航、全屏与返回、像素不可用时的提示。具体渲染由引擎完成；
 * 调用方用 `key` 区分不同检查，切换检查时整个外壳重建，旧检查未完成的请求随之取消。
 * 当 `medical-spatial` 可选插件启用且当前检查为已桥接的临床胸部 CT 时，提供「2D 常规阅片 / 三维 MPR（只读）」切换。
 */
export function ImagingViewer({ clinicalContext, locale, onFrameShown, source }: ImagingViewerSlotProps) {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const registry = usePluginRegistry()
  const queryClient = useContext(QueryClientContext)
  const medicalSpatialEnabled = registry.isEnabled('medical-spatial')
  const [seriesIndex, setSeriesIndex] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const [viewMode, setViewMode] = useState<'2d' | '3d'>('2d')
  const [bridgeStatus, setBridgeStatus] = useState<MedicalSpatialClinicalBridgeProbeResult>(UNAVAILABLE_BRIDGE_STATUS)
  const [handoffPending, setHandoffPending] = useState(false)
  const [handoffError, setHandoffError] = useState<string | null>(null)
  const rootRef = useRef<HTMLElement>(null)
  const reportedRef = useRef(false)
  const handoffAbortRef = useRef<AbortController | null>(null)
  const frameShownRef = useRef(onFrameShown)
  frameShownRef.current = onFrameShown
  const { loadBlock, study } = source
  const series = study.series[seriesIndex]
  // 外壳不构造像素块位置，只把引擎给出的位置交给同一条目的路径函数，因此位置类型在这里是 never。
  const engine: ImagingEngine<ImagingSeriesView, never> | undefined = series === undefined ? undefined : imagingEngines[series.kind]
  const blockPath = engine?.blockPath

  const isCtClinicalStudy = clinicalContext !== undefined
    && study.available
    && study.examCode === 'chest-ct-plain'
  const shouldProbeClinicalBridge = medicalSpatialEnabled && isCtClinicalStudy && queryClient !== undefined

  useEffect(() => {
    setViewMode('2d')
    setHandoffPending(false)
    setHandoffError(null)
    handoffAbortRef.current?.abort()
    handoffAbortRef.current = null
    if (!shouldProbeClinicalBridge) {
      setBridgeStatus(UNAVAILABLE_BRIDGE_STATUS)
    }
    return () => {
      handoffAbortRef.current?.abort()
      handoffAbortRef.current = null
    }
  }, [clinicalContext?.scopeKey, shouldProbeClinicalBridge, study.studyId])

  const canSwitch3dMpr = shouldProbeClinicalBridge && bridgeStatus.clinicalBridgeAvailable
  const canOpenWorkbenchHandoff = canSwitch3dMpr && bridgeStatus.writeAllowed
  const activeViewMode = canSwitch3dMpr ? viewMode : '2d'

  const handleOpenInWorkbench = useCallback(async () => {
    if (!canOpenWorkbenchHandoff || handoffPending) return
    handoffAbortRef.current?.abort()
    const controller = new AbortController()
    handoffAbortRef.current = controller
    setHandoffPending(true)
    setHandoffError(null)
    try {
      const mod = await registry.loadPlugin('medical-spatial')
      if (controller.signal.aborted) return
      if (mod?.handoffClinicalStudyToWorkbench === undefined) {
        setHandoffError(zh ? '三维影像工作台桥接插件暂不可用。' : '3D imaging workbench bridge is unavailable.')
        return
      }
      const handoff = await mod.handoffClinicalStudyToWorkbench(study.studyId, {
        title: zh ? '临床胸部 CT（AI / 3D 重建）' : 'Clinical Chest CT (AI / 3D)',
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (fullscreen) {
        await document.exitFullscreen?.().catch(() => undefined)
        if (controller.signal.aborted) return
      }
      openMedicalSpatialWorkbenchWithHandoff({
        projectId: handoff.projectId,
        volumeRef: handoff.volumeRef,
        title: handoff.title,
        alreadyImported: handoff.alreadyImported,
      })
    } catch (error) {
      if (controller.signal.aborted) return
      const normalized = error instanceof Error ? error : new Error(String(error))
      setHandoffError(getWorkspaceErrorMessage(normalized, messages))
    } finally {
      if (handoffAbortRef.current === controller) {
        handoffAbortRef.current = null
        setHandoffPending(false)
      }
    }
  }, [canOpenWorkbenchHandoff, fullscreen, handoffPending, messages, registry, study.studyId, zh])

  useEffect(() => {
    // DSH Surface 位于 ShadowRoot 内：document.fullscreenElement 会被重定向为 shadow host，
    // 真正进入全屏的元素要从阅片器所在的根节点读取。
    const onChange = () => {
      const root = rootRef.current
      setFullscreen(root !== null && (root.getRootNode() as Document | ShadowRoot).fullscreenElement === root)
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])
  const loadSeriesBlock = useCallback(
    (position: never, signal: AbortSignal) => loadBlock(`series/${seriesIndex}/${blockPath!(position)}`, signal),
    [blockPath, loadBlock, seriesIndex],
  )
  const handleFrameShown = useCallback(() => {
    if (reportedRef.current) return
    reportedRef.current = true
    frameShownRef.current?.()
  }, [])

  if (!study.available || series === undefined || engine === undefined) {
    return (
      <p className="border p-4 text-sm text-muted-foreground" role="status">
        {zh ? '影像暂不可用。报告仍可阅读；影像恢复后才能确认已阅。' : 'The images are currently unavailable. The report can still be read.'}
      </p>
    )
  }
  const { Engine } = engine
  return (
    <section
      aria-label={zh ? '影像阅片' : 'Image viewer'}
      className={`flex flex-col border bg-background ${fullscreen ? 'h-full' : 'h-[min(70vh,640px)]'}`}
      ref={rootRef}
    >
      {shouldProbeClinicalBridge && clinicalContext !== undefined ? (
        <MedicalSpatialBridgeProbe
          onStatusChange={setBridgeStatus}
          scopeKey={`${clinicalContext.scopeKey}:${study.studyId}`}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-b p-2 text-xs">
        {activeViewMode === '2d' && study.series.length > 1 ? study.series.map((_, index) => (
          <Button
            key={index}
            onClick={() => setSeriesIndex(index)}
            size="xs"
            variant={index === seriesIndex ? 'default' : 'outline'}
          >
            {zh ? `序列 ${index + 1}` : `Series ${index + 1}`}
          </Button>
        )) : null}
        <span className="text-muted-foreground">
          {activeViewMode === '3d'
            ? (zh ? '三维 MPR（只读）' : '3D MPR (Read-only)')
            : engine.summary(series, locale)}
        </span>
        {canSwitch3dMpr ? (
          <SegmentedControl
            aria-label={zh ? '影像阅片模式切换' : 'Imaging viewer mode switcher'}
            data-testid="imaging-viewer-mode-switcher"
            onValueChange={(next) => {
              if (next === '2d' || next === '3d') {
                setViewMode(next)
              }
            }}
            value={activeViewMode}
          >
            <SegmentedControlItem value="2d">
              {zh ? '2D 常规阅片' : '2D Viewer'}
            </SegmentedControlItem>
            <SegmentedControlItem value="3d">
              {zh ? '三维 MPR（只读）' : '3D MPR (Read-only)'}
            </SegmentedControlItem>
          </SegmentedControl>
        ) : null}
        {canOpenWorkbenchHandoff ? (
          <Button
            agentResponsibility
            data-testid="imaging-viewer-open-workbench-btn"
            disabled={handoffPending}
            onClick={() => void handleOpenInWorkbench()}
            size="xs"
            title={zh
              ? '一键桥接至医疗三维影像工作台，进行 AI 自动分割与 3D 表面重建（仅存科研工作区，不写入病历）'
              : 'Open a research copy in 3D Imaging Workbench for AI segmentation and 3D reconstruction'}
            type="button"
            variant="outline"
          >
            {handoffPending ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
            ) : (
              <SparklesIcon aria-hidden="true" className="size-3 text-info" />
            )}
            <span>
              {handoffPending
                ? (zh ? '正在桥接至三维工作台…' : 'Sending to 3D Workbench…')
                : (zh ? 'AI / 3D 重建' : 'AI / 3D Rebuild')}
            </span>
          </Button>
        ) : null}
        <Button
          className="ml-auto"
          onClick={() => {
            // 宿主或浏览器策略可能拒绝全屏，此时保持当前布局。
            if (fullscreen) void document.exitFullscreen?.().catch(() => undefined)
            else void rootRef.current?.requestFullscreen?.().catch(() => undefined)
          }}
          size="xs"
          variant="outline"
        >
          {fullscreen ? (zh ? '退出全屏' : 'Exit full screen') : (zh ? '全屏' : 'Full screen')}
        </Button>
      </div>
      {handoffError !== null ? (
        <div
          className="flex items-center justify-between gap-2 border-b bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
          data-testid="imaging-viewer-handoff-error"
          role="alert"
        >
          <span>{handoffError}</span>
          <Button onClick={() => setHandoffError(null)} size="xs" type="button" variant="ghost">
            {zh ? '关闭' : 'Dismiss'}
          </Button>
        </div>
      ) : null}
      {activeViewMode === '3d' && clinicalContext !== undefined ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <MedicalSpatialClinicalViewerSlot
            key={`${clinicalContext.scopeKey}:${study.studyId}`}
            locale={locale}
            onFallbackTo2d={() => setViewMode('2d')}
            onFrameShown={handleFrameShown}
            onOpenWorkbench={canOpenWorkbenchHandoff ? () => void handleOpenInWorkbench() : undefined}
            scopeKey={clinicalContext.scopeKey}
            studyId={study.studyId}
            writeAllowed={bridgeStatus.writeAllowed}
          />
        </div>
      ) : (
        <SectionErrorBoundary
          className="min-h-0 flex-1"
          description={zh
            ? '影像渲染引擎出现异常，仍可继续阅读检查报告并切换其他序列或重试加载。'
            : 'The image engine ran into an error. The report remains readable; try another series or retry.'}
          locale={locale}
          resetKey={`${study.studyId}:${seriesIndex}`}
          sectionLabel={zh ? '影像阅片引擎' : 'Image viewer engine'}
          testId="imaging-engine-error-boundary"
          variant="panel"
        >
          <Engine
            key={seriesIndex}
            loadBlock={loadSeriesBlock}
            locale={locale}
            onFrameShown={handleFrameShown}
            series={series}
          />
        </SectionErrorBoundary>
      )}
    </section>
  )
}
