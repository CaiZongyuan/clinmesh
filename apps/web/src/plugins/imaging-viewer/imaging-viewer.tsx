import type { ImagingSeriesView } from '@clinmesh/contracts/imaging'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { QueryClientContext, useQuery } from '@tanstack/react-query'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import type { ImagingViewerSlotProps, ImagingViewerSource } from '../../shell/plugin-contracts.ts'
import { MedicalSpatialClinicalViewerSlot, usePluginRegistry } from '../../shell/plugin-registry.tsx'
import { imagingEngines, type ImagingEngine } from './imaging-engines.ts'

export type { ImagingViewerSource }

function MedicalSpatialBridgeProbe({
  onAvailabilityChange,
  scopeKey,
}: {
  readonly onAvailabilityChange: (available: boolean) => void
  readonly scopeKey: string
}) {
  const registry = usePluginRegistry()
  const probeQuery = useQuery({
    queryKey: ['medical-spatial-clinical-availability', scopeKey],
    queryFn: async ({ signal }) => {
      const mod = await registry.loadPlugin('medical-spatial')
      if (mod === null) return false
      return await mod.probeClinicalBridgeAvailable(signal)
    },
    retry: false,
    staleTime: 15_000,
  })
  const available = probeQuery.data === true
  useEffect(() => {
    onAvailabilityChange(available)
  }, [available, onAvailabilityChange])
  return null
}

/**
 * 阅片外壳：检查与序列导航、全屏与返回、像素不可用时的提示。具体渲染由引擎完成；
 * 调用方用 `key` 区分不同检查，切换检查时整个外壳重建，旧检查未完成的请求随之取消。
 * 当 `medical-spatial` 可选插件启用且当前检查为已桥接的临床胸部 CT 时，提供「2D 常规阅片 / 三维 MPR（只读）」切换。
 */
export function ImagingViewer({ clinicalContext, locale, onFrameShown, source }: ImagingViewerSlotProps) {
  const zh = locale === 'zh-CN'
  const registry = usePluginRegistry()
  const queryClient = useContext(QueryClientContext)
  const medicalSpatialEnabled = registry.isEnabled('medical-spatial')
  const [seriesIndex, setSeriesIndex] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const [viewMode, setViewMode] = useState<'2d' | '3d'>('2d')
  const [clinicalBridgeAvailable, setClinicalBridgeAvailable] = useState(false)
  const rootRef = useRef<HTMLElement>(null)
  const reportedRef = useRef(false)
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
    if (!shouldProbeClinicalBridge) {
      setClinicalBridgeAvailable(false)
    }
  }, [clinicalContext?.scopeKey, shouldProbeClinicalBridge, study.studyId])

  const canSwitch3dMpr = shouldProbeClinicalBridge && clinicalBridgeAvailable
  const activeViewMode = canSwitch3dMpr ? viewMode : '2d'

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
          onAvailabilityChange={setClinicalBridgeAvailable}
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
      {activeViewMode === '3d' && clinicalContext !== undefined ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <MedicalSpatialClinicalViewerSlot
            key={`${clinicalContext.scopeKey}:${study.studyId}`}
            locale={locale}
            onFallbackTo2d={() => setViewMode('2d')}
            onFrameShown={handleFrameShown}
            scopeKey={clinicalContext.scopeKey}
            studyId={study.studyId}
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
