import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Slider } from '@clinmesh/ui/components/slider'
import {
  BrushIcon,
  CropIcon,
  CrosshairIcon,
  EraserIcon,
  HandIcon,
  LoaderCircleIcon,
  MessageSquarePlusIcon,
  PentagonIcon,
  RotateCcwIcon,
  RulerIcon,
  ScissorsIcon,
  SlidersHorizontalIcon,
  ZoomInIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  CT_WINDOW_PRESETS,
  getWindowPresetsForStudy,
  voxelToWorldLPS,
  type ArtifactRef,
  type DistanceMeasurementRecord,
  type HangingLayoutId,
  type MprPlane,
  type Vec3,
  type ViewerToolId,
} from '../core/mpr-geometry.ts'
import type { SurfaceMeshLayer } from '../core/msbg-surface.ts'
import { useMedicalSpatialViewerPreferences } from '../core/viewer-preferences.ts'
import type { NativeVolumeStore } from '../core/volume-store.ts'
import {
  MprViewport,
  type MprPolygonEvent,
  type MprReviewDiffOverlay,
  type MprSegmentOverlay,
  type MprSpatialCommentPin,
  type MprStrokeEvent,
} from './mpr-viewport.tsx'
import { Surface3DViewport } from './surface-3d-viewport.tsx'

export interface NativeMprViewState {
  readonly layout: HangingLayoutId
  readonly singlePlane: MprPlane
  readonly windowWidth: number
  readonly windowLevel: number
  readonly crosshairVoxel: readonly [number, number, number]
}

export interface NativeMprViewStateOverride {
  readonly nonce: number
  readonly layout?: HangingLayoutId | undefined
  readonly singlePlane?: MprPlane | undefined
  readonly windowWidth?: number | undefined
  readonly windowLevel?: number | undefined
  readonly crosshairVoxel?: readonly [number, number, number] | undefined
}

export interface NativeMprViewerProps {
  readonly locale: 'zh-CN' | 'en-US'
  readonly store: NativeVolumeStore
  readonly readOnly: boolean
  readonly initialWindowPresetId?: string | undefined
  readonly segmentationRef?: ArtifactRef | null | undefined
  readonly segments?: readonly MprSegmentOverlay[] | undefined
  readonly activeSegmentId?: string | null | undefined
  readonly surfaceLayers?: readonly SurfaceMeshLayer[] | undefined
  readonly measurements?: readonly DistanceMeasurementRecord[] | undefined
  readonly commentPins?: readonly MprSpatialCommentPin[] | undefined
  readonly reviewDiff?: MprReviewDiffOverlay | null | undefined
  readonly crosshairOverride?: readonly [number, number, number] | null | undefined
  readonly viewStateOverride?: NativeMprViewStateOverride | null | undefined
  readonly onCrosshairChange?: ((voxel: [number, number, number]) => void) | undefined
  readonly onViewStateChange?: ((state: NativeMprViewState) => void) | undefined
  readonly onDistanceMeasured?: ((record: Omit<DistanceMeasurementRecord, 'id' | 'label'>) => void) | undefined
  readonly onStrokeComplete?: ((event: MprStrokeEvent) => void) | undefined
  readonly onPolygonComplete?: ((event: MprPolygonEvent) => void) | undefined
  readonly onCommentPointPick?: ((pointLps: Vec3, plane: MprPlane, sliceIndex: number) => void) | undefined
  readonly onSelectCommentPin?: ((commentId: string) => void) | undefined
  readonly onFirstFrame?: (() => void) | undefined
  readonly showSurface3d?: boolean | undefined
  readonly surfaceEmptyHint?: string | undefined
  readonly contourOnlyOverride?: boolean | undefined
  readonly fourthQuadrantContent?: ReactNode | undefined
}

const EMPTY_SEGMENTS: readonly MprSegmentOverlay[] = []
const EMPTY_SURFACE_LAYERS: readonly SurfaceMeshLayer[] = []
const EMPTY_MEASUREMENTS: readonly DistanceMeasurementRecord[] = []
const EMPTY_COMMENT_PINS: readonly MprSpatialCommentPin[] = []

export function NativeMprViewer({
  locale,
  store,
  readOnly,
  initialWindowPresetId,
  segmentationRef = null,
  segments = EMPTY_SEGMENTS,
  activeSegmentId = null,
  surfaceLayers = EMPTY_SURFACE_LAYERS,
  measurements = EMPTY_MEASUREMENTS,
  commentPins = EMPTY_COMMENT_PINS,
  reviewDiff = null,
  crosshairOverride = null,
  viewStateOverride = null,
  onCrosshairChange,
  onViewStateChange,
  onDistanceMeasured,
  onStrokeComplete,
  onPolygonComplete,
  onCommentPointPick,
  onSelectCommentPin,
  onFirstFrame,
  showSurface3d = false,
  surfaceEmptyHint,
  contourOnlyOverride,
  fourthQuadrantContent,
}: NativeMprViewerProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const { preferences } = useMedicalSpatialViewerPreferences()

  const snapshot = useSyncExternalStore(
    useCallback(cb => store.subscribe(cb), [store]),
    useCallback(() => store.getSnapshot(), [store]),
    useCallback(() => store.getSnapshot(), [store]),
  )

  const grid = snapshot.descriptor?.grid ?? null
  const effectiveRecommendedWidth = snapshot.descriptor?.recommendedWindowWidth ?? snapshot.autoWindowLevel?.width
  const effectiveRecommendedLevel = snapshot.descriptor?.recommendedWindowLevel ?? snapshot.autoWindowLevel?.level
  const presets = useMemo(
    () => getWindowPresetsForStudy({
      modality: snapshot.descriptor?.modality,
      intensityUnit: snapshot.descriptor?.intensityUnit,
      recommendedWidth: effectiveRecommendedWidth,
      recommendedLevel: effectiveRecommendedLevel,
    }),
    [
      effectiveRecommendedLevel,
      effectiveRecommendedWidth,
      snapshot.descriptor?.intensityUnit,
      snapshot.descriptor?.modality,
    ],
  )

  const defaultPreset = useMemo(() => {
    const wantedId = initialWindowPresetId ?? preferences.defaultCtWindowPreset
    return presets.find(p => p.id === wantedId) ?? presets[0] ?? CT_WINDOW_PRESETS[0]!
  }, [initialWindowPresetId, preferences.defaultCtWindowPreset, presets])

  const has3dPanel = showSurface3d || fourthQuadrantContent !== undefined
  const [layout, setLayout] = useState<HangingLayoutId>(() => {
    if (readOnly && !has3dPanel && preferences.hangingLayout === '3d') return '1+2'
    return preferences.hangingLayout
  })
  const [singlePlane, setSinglePlane] = useState<MprPlane>('axial')
  const [activeTool, setActiveTool] = useState<ViewerToolId>('crosshair')
  const [windowWidth, setWindowWidth] = useState(defaultPreset.width)
  const [windowLevel, setWindowLevel] = useState(defaultPreset.level)
  const [brushRadiusMm, setBrushRadiusMm] = useState(6)
  const [resetNonce, setResetNonce] = useState(0)
  const [localMeasurements, setLocalMeasurements] = useState<DistanceMeasurementRecord[]>([])
  const [crosshair, setCrosshair] = useState<[number, number, number]>([0, 0, 0])
  const [initializedForStore, setInitializedForStore] = useState<NativeVolumeStore | null>(null)

  // Apply default preset when descriptor/preferences initialize or change live
  useEffect(() => {
    setWindowWidth(defaultPreset.width)
    setWindowLevel(defaultPreset.level)
  }, [defaultPreset.level, defaultPreset.width, store])

  // Apply hanging layout changes live when updated in /settings
  useEffect(() => {
    const nextLayout: HangingLayoutId = readOnly && !has3dPanel && preferences.hangingLayout === '3d'
      ? '1+2'
      : preferences.hangingLayout
    setLayout(nextLayout)
  }, [has3dPanel, preferences.hangingLayout, readOnly])

  // Initialize crosshair to center voxel once grid metadata arrives
  useEffect(() => {
    if (!grid || initializedForStore === store) return
    const [nx, ny, nz] = grid.dimensionsXYZ
    const center: [number, number, number] = [
      Math.floor((nx - 1) / 2),
      Math.floor((ny - 1) / 2),
      Math.floor((nz - 1) / 2),
    ]
    setCrosshair(center)
    onCrosshairChange?.(center)
    setInitializedForStore(store)
  }, [grid, initializedForStore, onCrosshairChange, store])

  // Sync external crosshair override (e.g., jumping to a spatial comment anchor)
  useEffect(() => {
    if (!crosshairOverride) return
    setCrosshair([crosshairOverride[0], crosshairOverride[1], crosshairOverride[2]])
  }, [crosshairOverride])

  // Apply explicit saved-scene presentation restore override
  useEffect(() => {
    if (!viewStateOverride) return
    if (viewStateOverride.layout) {
      const targetLayout = readOnly && !showSurface3d && viewStateOverride.layout === '3d'
        ? '1+2'
        : viewStateOverride.layout
      setLayout(targetLayout)
    }
    if (viewStateOverride.singlePlane) {
      setSinglePlane(viewStateOverride.singlePlane)
    }
    if (typeof viewStateOverride.windowWidth === 'number' && viewStateOverride.windowWidth > 0) {
      setWindowWidth(viewStateOverride.windowWidth)
    }
    if (typeof viewStateOverride.windowLevel === 'number' && Number.isFinite(viewStateOverride.windowLevel)) {
      setWindowLevel(viewStateOverride.windowLevel)
    }
    if (viewStateOverride.crosshairVoxel) {
      const next: [number, number, number] = [
        viewStateOverride.crosshairVoxel[0],
        viewStateOverride.crosshairVoxel[1],
        viewStateOverride.crosshairVoxel[2],
      ]
      setCrosshair(next)
      onCrosshairChange?.(next)
    }
  }, [onCrosshairChange, readOnly, showSurface3d, viewStateOverride])

  useEffect(() => {
    onViewStateChange?.({
      layout,
      singlePlane,
      windowWidth,
      windowLevel,
      crosshairVoxel: crosshair,
    })
  }, [crosshair, layout, onViewStateChange, singlePlane, windowLevel, windowWidth])

  // Reset edit tool back to crosshair if switching to read-only
  useEffect(() => {
    if (readOnly && activeTool !== 'crosshair' && activeTool !== 'pan' && activeTool !== 'zoom' && activeTool !== 'window-level' && activeTool !== 'measure-distance') {
      setActiveTool('crosshair')
    }
  }, [activeTool, readOnly])

  const handleCrosshairChange = useCallback((next: [number, number, number]) => {
    setCrosshair(next)
    onCrosshairChange?.(next)
  }, [onCrosshairChange])

  const handleWindowLevelChange = useCallback((w: number, l: number) => {
    setWindowWidth(w)
    setWindowLevel(l)
  }, [])

  const handleDistanceMeasured = useCallback((record: Omit<DistanceMeasurementRecord, 'id' | 'label'>) => {
    if (onDistanceMeasured) {
      onDistanceMeasured(record)
      return
    }
    setLocalMeasurements(prev => [
      ...prev,
      {
        ...record,
        id: `m-${Date.now()}-${prev.length + 1}`,
        label: `D${prev.length + 1}`,
      },
    ])
  }, [onDistanceMeasured])

  const handleReset = useCallback(() => {
    setWindowWidth(defaultPreset.width)
    setWindowLevel(defaultPreset.level)
    setLocalMeasurements([])
    if (grid) {
      const [nx, ny, nz] = grid.dimensionsXYZ
      handleCrosshairChange([Math.floor((nx - 1) / 2), Math.floor((ny - 1) / 2), Math.floor((nz - 1) / 2)])
    }
    setResetNonce(n => n + 1)
  }, [defaultPreset.level, defaultPreset.width, grid, handleCrosshairChange])

  const effectiveMeasurements = onDistanceMeasured ? measurements : localMeasurements
  const effectiveMaskOpacity = Math.max(0.05, Math.min(1, preferences.maskOpacityPct / 100))
  const crosshairLps = useMemo<Vec3 | null>(() => (
    grid ? voxelToWorldLPS(grid, crosshair) : null
  ), [crosshair, grid])

  const renderMprPlane = (plane: MprPlane) => (
    <MprViewport
      activeSegmentId={activeSegmentId}
      activeTool={activeTool}
      brushRadiusMm={brushRadiusMm}
      commentPins={commentPins}
      contourOnly={contourOnlyOverride ?? preferences.contourOnly}
      crosshairVoxel={crosshair}
      globalMaskOpacity={effectiveMaskOpacity}
      locale={locale}
      measurements={effectiveMeasurements}
      onCommentPointPick={onCommentPointPick}
      onCrosshairChange={handleCrosshairChange}
      onDistanceMeasured={handleDistanceMeasured}
      onFirstFrame={plane === 'axial' ? onFirstFrame : undefined}
      onPolygonComplete={onPolygonComplete}
      onSelectCommentPin={onSelectCommentPin}
      onStrokeComplete={onStrokeComplete}
      onWindowLevelChange={handleWindowLevelChange}
      plane={plane}
      readOnly={readOnly}
      resetNonce={resetNonce}
      reviewDiff={reviewDiff}
      segmentationRef={segmentationRef}
      segments={segments}
      snapshot={snapshot}
      store={store}
      windowLevel={windowLevel}
      windowWidth={windowWidth}
    />
  )

  const hydrationPct = snapshot.totalSlices > 0
    ? Math.min(100, Math.round((snapshot.hydratedSlices / snapshot.totalSlices) * 100))
    : 0

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      data-agent-hidden="true"
      data-testid="native-mpr-viewer"
    >
      {/* Compact single-row clinical/research toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-card px-2 py-1.5 text-xs">
        {/* Hanging layout switcher */}
        <SegmentedControl
          aria-label={zh ? '三维视口布局' : '3D viewport layout'}
          data-testid="mpr-layout-switcher"
          onValueChange={(val) => {
            if (val === '2x2' || val === '1+2' || val === 'single' || val === '3d') {
              setLayout(val)
            }
          }}
          value={layout}
        >
          <SegmentedControlItem value="1+2">{zh ? '1+2' : '1+2'}</SegmentedControlItem>
          <SegmentedControlItem value="2x2">{zh ? '2×2' : '2×2'}</SegmentedControlItem>
          <SegmentedControlItem value="single">{zh ? '单平面' : 'Single'}</SegmentedControlItem>
          {has3dPanel ? (
            <SegmentedControlItem value="3d">{zh ? '3D' : '3D'}</SegmentedControlItem>
          ) : null}
        </SegmentedControl>

        {layout === 'single' ? (
          <SegmentedControl
            aria-label={zh ? '单平面选择' : 'Single plane selector'}
            onValueChange={(val) => {
              if (val === 'axial' || val === 'coronal' || val === 'sagittal') {
                setSinglePlane(val)
              }
            }}
            value={singlePlane}
          >
            <SegmentedControlItem value="axial">{zh ? '轴位' : 'Ax'}</SegmentedControlItem>
            <SegmentedControlItem value="coronal">{zh ? '冠状' : 'Cor'}</SegmentedControlItem>
            <SegmentedControlItem value="sagittal">{zh ? '矢状' : 'Sag'}</SegmentedControlItem>
          </SegmentedControl>
        ) : null}

        {/* Read-only navigation & measurement tools */}
        <div className="flex items-center gap-0.5 border-l pl-1.5">
          <Button
            aria-label={zh ? '十字定位' : 'Crosshair'}
            onClick={() => setActiveTool('crosshair')}
            size="xs"
            title={zh ? '十字定位' : 'Crosshair'}
            type="button"
            variant={activeTool === 'crosshair' ? 'default' : 'ghost'}
          >
            <CrosshairIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            aria-label={zh ? '平移' : 'Pan'}
            onClick={() => setActiveTool('pan')}
            size="xs"
            title={zh ? '平移' : 'Pan'}
            type="button"
            variant={activeTool === 'pan' ? 'default' : 'ghost'}
          >
            <HandIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            aria-label={zh ? '缩放' : 'Zoom'}
            onClick={() => setActiveTool('zoom')}
            size="xs"
            title={zh ? '缩放' : 'Zoom'}
            type="button"
            variant={activeTool === 'zoom' ? 'default' : 'ghost'}
          >
            <ZoomInIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            aria-label={zh ? '调节窗宽窗位' : 'Window / Level'}
            onClick={() => setActiveTool('window-level')}
            size="xs"
            title={zh ? '窗宽窗位（右键拖拽亦可随时调节）' : 'Window / Level (or right-drag)'}
            type="button"
            variant={activeTool === 'window-level' ? 'default' : 'ghost'}
          >
            <SlidersHorizontalIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            aria-label={zh ? '直线测距' : 'Measure distance'}
            data-testid="mpr-tool-measure"
            onClick={() => setActiveTool('measure-distance')}
            size="xs"
            title={zh ? '两点直线测距 (mm)' : '2-point distance ruler (mm)'}
            type="button"
            variant={activeTool === 'measure-distance' ? 'default' : 'ghost'}
          >
            <RulerIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>

        {/* Research interactive segmentation & spatial comment tools (hidden when readOnly) */}
        {!readOnly ? (
          <div className="flex items-center gap-0.5 border-l pl-1.5" data-testid="mpr-edit-tools">
            <Button
              aria-label={zh ? '笔刷分割' : 'Brush'}
              data-testid="mpr-tool-brush"
              onClick={() => setActiveTool('brush')}
              size="xs"
              title={zh ? '笔刷分割' : 'Brush'}
              type="button"
              variant={activeTool === 'brush' ? 'default' : 'ghost'}
            >
              <BrushIcon aria-hidden="true" className="size-3.5" />
            </Button>
            <Button
              aria-label={zh ? '橡皮擦除' : 'Eraser'}
              data-testid="mpr-tool-erase"
              onClick={() => setActiveTool('erase')}
              size="xs"
              title={zh ? '橡皮擦除' : 'Eraser'}
              type="button"
              variant={activeTool === 'erase' ? 'default' : 'ghost'}
            >
              <EraserIcon aria-hidden="true" className="size-3.5" />
            </Button>
            <Button
              aria-label={zh ? '多边形填充' : 'Polygon fill'}
              data-testid="mpr-tool-polygon"
              onClick={() => setActiveTool('contour-fill')}
              size="xs"
              title={zh ? '多边形区域填充（双击闭合）' : 'Polygon fill (double-click to close)'}
              type="button"
              variant={activeTool === 'contour-fill' ? 'default' : 'ghost'}
            >
              <PentagonIcon aria-hidden="true" className="size-3.5" />
            </Button>
            <Button
              aria-label={zh ? '剪刀剔除' : 'Scissors cut'}
              data-testid="mpr-tool-scissors-cut"
              onClick={() => setActiveTool('scissors-cut')}
              size="xs"
              title={zh ? '剪刀剔除框内区域（双击闭合）' : 'Scissors cut inside (double-click)'}
              type="button"
              variant={activeTool === 'scissors-cut' ? 'default' : 'ghost'}
            >
              <ScissorsIcon aria-hidden="true" className="size-3.5" />
            </Button>
            <Button
              aria-label={zh ? '剪刀保留框内' : 'Scissors keep inside'}
              data-testid="mpr-tool-scissors-keep"
              onClick={() => setActiveTool('scissors-keep')}
              size="xs"
              title={zh ? '剪刀保留框内区域、清除框外（双击闭合）' : 'Scissors keep inside (double-click)'}
              type="button"
              variant={activeTool === 'scissors-keep' ? 'default' : 'ghost'}
            >
              <CropIcon aria-hidden="true" className="size-3.5" />
            </Button>
            {onCommentPointPick !== undefined ? (
              <Button
                aria-label={zh ? '空间批注' : 'Spatial comment'}
                data-testid="mpr-tool-comment"
                onClick={() => setActiveTool('comment-point')}
                size="xs"
                title={zh ? '点击影像放置空间批注锚点' : 'Place spatial comment pin'}
                type="button"
                variant={activeTool === 'comment-point' ? 'default' : 'ghost'}
              >
                <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
              </Button>
            ) : null}
            {(activeTool === 'brush' || activeTool === 'erase') ? (
              <div className="ml-1 flex items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {brushRadiusMm} mm
                </span>
                <Slider
                  className="w-20"
                  max={30}
                  min={1}
                  onValueChange={(v) => {
                    const next = Array.isArray(v) ? v[0] : v
                    if (typeof next === 'number') setBrushRadiusMm(next)
                  }}
                  step={1}
                  thumbLabel={zh ? '笔刷半径' : 'Brush radius'}
                  value={brushRadiusMm}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Window/Level Presets */}
        <div className="flex flex-wrap items-center gap-1 border-l pl-1.5" data-testid="mpr-window-presets">
          {presets.map(preset => {
            const active = Math.abs(windowWidth - preset.width) <= 2 && Math.abs(windowLevel - preset.level) <= 2
            return (
              <Button
                key={preset.id}
                onClick={() => {
                  setWindowWidth(preset.width)
                  setWindowLevel(preset.level)
                }}
                size="xs"
                type="button"
                variant={active ? 'secondary' : 'ghost'}
              >
                {zh ? preset.labelZh : preset.labelEn}
              </Button>
            )
          })}
        </div>

        {/* Right side: Hydration status + Reset */}
        <div className="ml-auto flex items-center gap-1.5">
          {!snapshot.volumeReady && snapshot.totalSlices > 0 ? (
            <Badge className="gap-1 font-mono text-[10px] tabular-nums" variant="secondary">
              <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
              <span>{zh ? `重建 ${hydrationPct}%` : `MPR ${hydrationPct}%`}</span>
            </Badge>
          ) : null}
          <Button
            aria-label={zh ? '重置视图' : 'Reset view'}
            onClick={handleReset}
            size="xs"
            title={zh ? '重置窗宽窗位、缩放与十字定位' : 'Reset view'}
            type="button"
            variant="ghost"
          >
            <RotateCcwIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '重置' : 'Reset'}</span>
          </Button>
        </div>
      </div>

      {/* Viewport Grid */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 bg-black/95 p-1.5">
        {layout === 'single' ? (
          renderMprPlane(singlePlane)
        ) : layout === '3d' && has3dPanel ? (
          fourthQuadrantContent !== undefined
            ? <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{fourthQuadrantContent}</div>
            : <Surface3DViewport crosshairLps={crosshairLps} emptyHint={surfaceEmptyHint} layers={surfaceLayers} locale={locale} />
        ) : layout === '1+2' ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-1.5 md:grid-cols-12">
            <div className="flex min-h-0 flex-col md:col-span-7">
              {renderMprPlane('axial')}
            </div>
            <div className="grid min-h-0 grid-rows-2 gap-1.5 md:col-span-5">
              {renderMprPlane('coronal')}
              {renderMprPlane('sagittal')}
            </div>
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-2 grid-rows-2 gap-1.5">
            {renderMprPlane('axial')}
            {renderMprPlane('coronal')}
            {renderMprPlane('sagittal')}
            {fourthQuadrantContent !== undefined ? (
              <div className="flex min-h-0 flex-col overflow-hidden">{fourthQuadrantContent}</div>
            ) : showSurface3d ? (
              <Surface3DViewport crosshairLps={crosshairLps} emptyHint={surfaceEmptyHint} layers={surfaceLayers} locale={locale} />
            ) : (
              <div className="flex flex-col justify-between rounded-md border border-border/50 bg-card/10 p-3 text-xs text-white/80">
                <div className="space-y-1.5">
                  <div className="font-semibold text-white">
                    {zh ? '三维体素信息' : 'Volume Info'}
                  </div>
                  {grid ? (
                    <dl className="space-y-1 font-mono text-[11px] text-white/75 tabular-nums">
                      <div className="flex justify-between gap-2">
                        <dt className="font-sans text-white/55">{zh ? '矩阵尺寸' : 'Dimensions'}</dt>
                        <dd>{grid.dimensionsXYZ[0]} × {grid.dimensionsXYZ[1]} × {grid.dimensionsXYZ[2]}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="font-sans text-white/55">{zh ? '模态 / 单位' : 'Modality'}</dt>
                        <dd>{snapshot.descriptor?.modality ?? 'CT'} ({snapshot.descriptor?.intensityUnit ?? 'HU'})</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="font-sans text-white/55">{zh ? '已加载层数' : 'Slices'}</dt>
                        <dd>{snapshot.hydratedSlices} / {snapshot.totalSlices}</dd>
                      </div>
                    </dl>
                  ) : null}
                </div>
                {effectiveMeasurements.length > 0 ? (
                  <div className="border-t border-white/15 pt-2">
                    <div className="mb-1 font-medium text-white/90">
                      {zh ? `直线测距 (${effectiveMeasurements.length})` : `Measurements (${effectiveMeasurements.length})`}
                    </div>
                    <ul className="max-h-24 space-y-0.5 overflow-y-auto font-mono text-[11px] text-warning tabular-nums">
                      {effectiveMeasurements.map(m => (
                        <li className="flex justify-between gap-2" key={m.id}>
                          <span>{m.label}</span>
                          <span>{m.distanceMm.toFixed(1)} mm</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-[11px] text-white/55">
                    {zh
                      ? '滚轮切层 · 右键拖拽调窗 · 中键拖拽平移 · 临床只读模式'
                      : 'Scroll slices · Right-drag W/L · Middle-drag pan · Clinical read-only'}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
