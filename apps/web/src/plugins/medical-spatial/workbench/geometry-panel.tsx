import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import {
  AlertTriangleIcon,
  BoxIcon,
  CalculatorIcon,
  CrosshairIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  Trash2Icon,
} from 'lucide-react'
import { useState } from 'react'
import type {
  CoreReconstructSurfaceResult,
  CoreSegmentSummary,
  CoreSpatialVolumeResult,
  CoreSurfaceDistanceResult,
  CoreVascularTerritoryResult,
} from '../core/core-client.ts'
import { isHuStudy, type ArtifactRef, type DistanceMeasurementRecord, type Vec3 } from '../core/mpr-geometry.ts'
import type { SegmentIntensityStats } from '../core/volume-store.ts'

export interface SurfaceQueueEntry {
  readonly segmentId: string
  readonly status: 'idle' | 'running' | 'ready' | 'failed'
  readonly progressPct: number
  readonly visible: boolean
  readonly result?: CoreReconstructSurfaceResult | undefined
  readonly errorMessage?: string | undefined
}

export interface GeometryPanelProps {
  readonly locale: 'zh-CN' | 'en-US'
  readonly readOnly: boolean
  readonly exportAllowed: boolean
  readonly activeSegmentationRef: ArtifactRef | null
  readonly modality?: string | null | undefined
  readonly intensityUnit?: string | null | undefined
  readonly segments: readonly CoreSegmentSummary[]
  readonly segmentStats?: Readonly<Record<string, SegmentIntensityStats>> | undefined
  readonly surfaceQueue: Readonly<Record<string, SurfaceQueueEntry>>
  readonly volumeReport: CoreSpatialVolumeResult | null
  readonly volumeBusy: boolean
  readonly measurements: readonly DistanceMeasurementRecord[]
  readonly errorMessage: string | null
  readonly onReconstructSegment: (segmentId: string, smoothingIterations: number) => void
  readonly onReconstructAll: (smoothingIterations: number) => void
  readonly onToggleSurfaceVisible: (segmentId: string) => void
  readonly onComputeVolume: () => void
  readonly onExportVtp: (entry: SurfaceQueueEntry) => void
  readonly onExportStl?: ((entry: SurfaceQueueEntry) => void) | undefined
  readonly onExportObj?: ((entry: SurfaceQueueEntry) => void) | undefined
  readonly onJumpToMeasurement: (record: DistanceMeasurementRecord) => void
  readonly onDeleteMeasurement: (id: string) => void
  readonly onJumpToLps?: ((pointLps: Vec3) => void) | undefined
  readonly surfaceDistanceReport?: CoreSurfaceDistanceResult | null | undefined
  readonly surfaceDistanceBusy?: boolean | undefined
  readonly onComputeSurfaceDistance?: ((segIdA: string, segIdB: string) => void) | undefined
  readonly territoryReport?: CoreVascularTerritoryResult | null | undefined
  readonly territoryBusy?: boolean | undefined
  readonly onComputeVascularTerritory?: ((organSegId: string, vesselSegIds: readonly string[]) => void) | undefined
}

function formatBoundsExtentMm(bounds: readonly [number, number, number, number, number, number] | null): string | null {
  if (!bounds) return null
  const dx = Math.max(0, bounds[1] - bounds[0])
  const dy = Math.max(0, bounds[3] - bounds[2])
  const dz = Math.max(0, bounds[5] - bounds[4])
  return `${dx.toFixed(1)} × ${dy.toFixed(1)} × ${dz.toFixed(1)} mm`
}

export function GeometryPanel({
  locale,
  readOnly,
  exportAllowed,
  activeSegmentationRef,
  modality,
  intensityUnit,
  segments,
  segmentStats,
  surfaceQueue,
  volumeReport,
  volumeBusy,
  measurements,
  errorMessage,
  onReconstructSegment,
  onReconstructAll,
  onToggleSurfaceVisible,
  onComputeVolume,
  onExportVtp,
  onExportStl,
  onExportObj,
  onJumpToMeasurement,
  onDeleteMeasurement,
  onJumpToLps,
  surfaceDistanceReport = null,
  surfaceDistanceBusy = false,
  onComputeSurfaceDistance,
  territoryReport = null,
  territoryBusy = false,
  onComputeVascularTerritory,
}: GeometryPanelProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [smoothing, setSmoothing] = useState('10')
  const [distMeshA, setDistMeshA] = useState('')
  const [distMeshB, setDistMeshB] = useState('')
  const [organSegId, setOrganSegId] = useState('')
  const [vesselSegIds, setVesselSegIds] = useState<string[]>([])
  const unitSuffix = isHuStudy(intensityUnit, modality) ? ' HU' : ''
  const readySurfaceEntries = Object.values(surfaceQueue).filter(e => e.status === 'ready' && e.result && !e.result.isEmpty)
  const effectiveMeshA = readySurfaceEntries.some(e => e.segmentId === distMeshA) ? distMeshA : (readySurfaceEntries[0]?.segmentId ?? '')
  const effectiveMeshB = readySurfaceEntries.some(e => e.segmentId === distMeshB) ? distMeshB : (readySurfaceEntries[1]?.segmentId ?? '')
  const effectiveOrganId = segments.some(s => s.segmentId === organSegId) ? organSegId : (segments[0]?.segmentId ?? '')
  const validVesselIds = vesselSegIds.filter(id => id !== effectiveOrganId && segments.some(s => s.segmentId === id))

  const smoothingIterations = Number(smoothing) || 0
  const hasAnyRunning = Object.values(surfaceQueue).some(item => item.status === 'running')

  return (
    <div className="space-y-3 text-xs" data-testid="ms-geometry-panel">
      {/* 3D Surface Reconstruction Queue */}
      <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">
            {zh ? '3D 表面重建队列' : '3D Surface Reconstruction'}
          </span>
          <Badge variant="outline">VTK + MSBG</Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Select onValueChange={v => { if (v) setSmoothing(v) }} value={smoothing}>
            <SelectTrigger aria-label={zh ? '网格平滑迭代' : 'Mesh smoothing'} className="h-7 flex-1 text-xs" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="0">{zh ? '原始表面 (0 次平滑)' : 'Raw surface (0 iter)'}</SelectItem>
              <SelectItem value="10">{zh ? '轻度平滑 (10 次)' : 'Light smooth (10 iter)'}</SelectItem>
              <SelectItem value="20">{zh ? '精细平滑 (20 次)' : 'Fine smooth (20 iter)'}</SelectItem>
            </SelectContent>
          </Select>

          {!readOnly ? (
            <Button
              agentResponsibility
              data-testid="ms-reconstruct-all-btn"
              disabled={!activeSegmentationRef || segments.length === 0 || hasAnyRunning}
              onClick={() => onReconstructAll(smoothingIterations)}
              size="xs"
              type="button"
            >
              {hasAnyRunning ? (
                <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
              ) : (
                <BoxIcon aria-hidden="true" className="size-3" />
              )}
              <span>{zh ? '重建全部' : 'Reconstruct All'}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {errorMessage !== null ? (
        <Alert variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {/* Per-segment reconstruction list */}
      <div className="space-y-1.5">
        {segments.length === 0 ? (
          <p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
            {zh
              ? '选择或创建分割图层后，可在此触发 Python VTK 3D 表面重建并在 3D 视口中交互查看。'
              : 'Select or create a segmentation to reconstruct 3D VTK surfaces.'}
          </p>
        ) : (
          segments.map(seg => {
            const entry = surfaceQueue[seg.segmentId]
            const status = entry?.status ?? 'idle'
            const res = entry?.result
            const extent = formatBoundsExtentMm(res?.boundsLPS ?? null)
            const stats = segmentStats?.[seg.segmentId]
            const bboxDiagMm = res?.boundsLPS
              ? Math.hypot(
                  res.boundsLPS[1] - res.boundsLPS[0],
                  res.boundsLPS[3] - res.boundsLPS[2],
                  res.boundsLPS[5] - res.boundsLPS[4],
                )
              : (stats?.boundingDiagonalMm ?? null)

            return (
              <div
                className="space-y-1.5 rounded-md border bg-background p-2"
                data-testid={`ms-surface-item-${seg.segmentId}`}
                key={seg.segmentId}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate font-medium text-foreground">{seg.label}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    {status === 'ready' ? (
                      <Button
                        aria-label={entry?.visible ? (zh ? '隐藏 3D 模型' : 'Hide 3D mesh') : (zh ? '显示 3D 模型' : 'Show 3D mesh')}
                        onClick={() => onToggleSurfaceVisible(seg.segmentId)}
                        size="icon-xs"
                        type="button"
                        variant="ghost"
                      >
                        {entry?.visible ? (
                          <EyeIcon aria-hidden="true" className="size-3.5 text-foreground" />
                        ) : (
                          <EyeOffIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                        )}
                      </Button>
                    ) : null}
                    {status === 'ready' && (res?.vtpAssetId || res?.mesh) ? (
                      <Button
                        agentResponsibility
                        aria-label={zh ? '导出 VTP 网格' : 'Export VTP mesh'}
                        data-testid={`ms-export-mesh-vtp-${seg.segmentId}`}
                        disabled={!exportAllowed}
                        onClick={() => entry && onExportVtp(entry)}
                        size="icon-xs"
                        title={exportAllowed ? (zh ? '下载 .vtp 表面网格' : 'Download .vtp mesh') : (zh ? '本机导出策略受限' : 'Export restricted')}
                        type="button"
                        variant="ghost"
                      >
                        <DownloadIcon aria-hidden="true" className="size-3" />
                      </Button>
                    ) : null}
                    {!readOnly ? (
                      <Button
                        agentResponsibility
                        data-testid={`ms-reconstruct-seg-btn-${seg.segmentId}`}
                        disabled={!activeSegmentationRef || status === 'running'}
                        onClick={() => onReconstructSegment(seg.segmentId, smoothingIterations)}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        {status === 'running' ? (
                          <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
                        ) : (
                          <RefreshCwIcon aria-hidden="true" className="size-3" />
                        )}
                        <span>
                          {status === 'running'
                            ? `${entry?.progressPct ?? 0}%`
                            : status === 'ready'
                              ? (zh ? '更新' : 'Rebuild')
                              : (zh ? '重建' : 'Build')}
                        </span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                {status === 'ready' && res ? (
                  <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                    <div>
                      <dt className="inline font-sans">{zh ? '三角面：' : 'Tris: '}</dt>
                      <dd className="inline text-foreground">{res.triangleCount.toLocaleString()}</dd>
                    </div>
                    <div>
                      <dt className="inline font-sans">{zh ? '表面积：' : 'Area: '}</dt>
                      <dd className="inline text-foreground">{(res.surfaceAreaMm2 / 100).toFixed(2)} cm²</dd>
                    </div>
                    <div>
                      <dt className="inline font-sans">{zh ? '掩膜体积：' : 'Vol: '}</dt>
                      <dd className="inline text-foreground">{res.sourceMaskVolumeMl.toFixed(2)} mL</dd>
                    </div>
                    {extent ? (
                      <div className="col-span-2 truncate">
                        <dt className="inline font-sans">{zh ? '外包尺寸：' : 'Extent: '}</dt>
                        <dd className="inline text-foreground">{extent}</dd>
                      </div>
                    ) : null}
                    {bboxDiagMm !== null && Number.isFinite(bboxDiagMm) ? (
                      <div>
                        <dt className="inline font-sans">{zh ? '外包对角线：' : 'BBox Diag: '}</dt>
                        <dd className="inline text-foreground">{bboxDiagMm.toFixed(1)} mm</dd>
                      </div>
                    ) : null}
                    {stats ? (
                      <div className="col-span-2 truncate">
                        <dt className="inline font-sans">{zh ? '灰度均值±SD：' : 'Mean ± SD: '}</dt>
                        <dd className="inline text-foreground">
                          {stats.meanHu.toFixed(1)} ± {stats.stdHu.toFixed(1)}{unitSuffix}
                        </dd>
                      </div>
                    ) : null}
                    {!readOnly && (onExportStl || onExportObj) ? (
                      <div className="col-span-2 mt-1 flex flex-wrap items-center gap-1 border-t pt-1 font-sans">
                        {onExportStl ? (
                          <Button
                            agentResponsibility
                            data-testid={`ms-export-mesh-stl-${seg.segmentId}`}
                            disabled={!exportAllowed}
                            onClick={() => entry && onExportStl(entry)}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <DownloadIcon aria-hidden="true" className="size-3" />
                            <span>STL</span>
                          </Button>
                        ) : null}
                        {onExportObj ? (
                          <Button
                            agentResponsibility
                            data-testid={`ms-export-mesh-obj-${seg.segmentId}`}
                            disabled={!exportAllowed}
                            onClick={() => entry && onExportObj(entry)}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            <DownloadIcon aria-hidden="true" className="size-3" />
                            <span>OBJ</span>
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </dl>
                ) : status === 'failed' ? (
                  <p className="text-[11px] text-destructive">
                    {entry?.errorMessage ?? (zh ? '3D 重建失败，请检查掩膜是否非空后重试。' : 'Reconstruction failed.')}
                  </p>
                ) : (
                  <div className="space-y-0.5 text-[11px] text-muted-foreground">
                    <p>{zh ? `体素 ${seg.voxelCount.toLocaleString()} · 尚未重建 3D 网格` : `${seg.voxelCount} voxels · Not built`}</p>
                    {stats ? (
                      <p className="font-mono text-[10px] tabular-nums">
                        {zh
                          ? `均值 ${stats.meanHu.toFixed(1)} ± ${stats.stdHu.toFixed(1)}${unitSuffix}${bboxDiagMm !== null ? ` · 外包对角线 ${bboxDiagMm.toFixed(1)} mm` : ''}`
                          : `Mean ${stats.meanHu.toFixed(1)} ± ${stats.stdHu.toFixed(1)}${unitSuffix}${bboxDiagMm !== null ? ` · BBox Diag ${bboxDiagMm.toFixed(1)} mm` : ''}`}
                      </p>
                    ) : null}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* Authoritative Quantitative Volume (spatial.volume) */}
      <div className="space-y-2 rounded-md border p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">
            {zh ? '定量体积分析' : 'Quantitative Volume'}
          </span>
          <Button
            agentResponsibility
            data-testid="ms-compute-volume-btn"
            disabled={!activeSegmentationRef || segments.length === 0 || volumeBusy}
            onClick={onComputeVolume}
            size="xs"
            type="button"
            variant="outline"
          >
            {volumeBusy ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
            ) : (
              <CalculatorIcon aria-hidden="true" className="size-3" />
            )}
            <span>{zh ? '权威测算' : 'Measure'}</span>
          </Button>
        </div>

        {volumeReport ? (
          <div className="space-y-1" data-testid="ms-volume-report">
            {volumeReport.segments.map(row => (
              <div
                className="flex items-center justify-between gap-2 rounded bg-muted/30 px-2 py-1 text-[11px] tabular-nums"
                key={row.segmentId}
              >
                <span className="truncate font-medium text-foreground">{row.label}</span>
                <span className="shrink-0 font-mono text-foreground">
                  {row.volumeMl.toFixed(3)} mL ({row.volumeMm3.toFixed(1)} mm³)
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-muted-foreground">
            {zh
              ? '按仿射行列式 |det(M)| 精确计算各独立分割对象的物理体积（mL / mm³）。'
              : 'Compute exact physical volume (mL / mm³) per segment via affine determinant.'}
          </p>
        )}
      </div>

      {/* Surface-to-Surface Continuous Distance (spatial.distance) */}
      {!readOnly && onComputeSurfaceDistance && readySurfaceEntries.length >= 2 ? (
        <div className="space-y-2 rounded-md border p-2.5" data-testid="ms-surface-distance-section">
          <div className="font-semibold text-foreground">
            {zh ? '三维表面最小距离' : 'Surface-to-Surface Distance'}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <Select onValueChange={v => { if (v) setDistMeshA(v) }} value={effectiveMeshA}>
              <SelectTrigger aria-label={zh ? '网格 A' : 'Mesh A'} className="h-7 text-xs" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {readySurfaceEntries.map(e => (
                  <SelectItem key={e.segmentId} value={e.segmentId}>{e.result?.label ?? e.segmentId}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select onValueChange={v => { if (v) setDistMeshB(v) }} value={effectiveMeshB}>
              <SelectTrigger aria-label={zh ? '网格 B' : 'Mesh B'} className="h-7 text-xs" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {readySurfaceEntries.map(e => (
                  <SelectItem key={e.segmentId} value={e.segmentId}>{e.result?.label ?? e.segmentId}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            agentResponsibility
            className="w-full"
            data-testid="ms-surface-distance-btn"
            disabled={surfaceDistanceBusy || !effectiveMeshA || !effectiveMeshB || effectiveMeshA === effectiveMeshB}
            onClick={() => onComputeSurfaceDistance(effectiveMeshA, effectiveMeshB)}
            size="xs"
            type="button"
            variant="outline"
          >
            {surfaceDistanceBusy ? <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" /> : null}
            <span>{zh ? '计算精确三角面距' : 'Compute Surface Distance'}</span>
          </Button>
          {surfaceDistanceReport ? (
            <div className="space-y-1.5 rounded bg-muted/30 px-2 py-1.5 font-mono text-[11px] tabular-nums" data-testid="ms-surface-distance-result">
              <div className="font-semibold text-foreground">
                {zh ? `最小距离：${surfaceDistanceReport.distanceMm.toFixed(2)} mm` : `Min Distance: ${surfaceDistanceReport.distanceMm.toFixed(2)} mm`}
                {surfaceDistanceReport.surfacesIntersect ? (zh ? '（表面相交）' : ' (Intersects)') : ''}
              </div>
              {onJumpToLps ? (
                <div className="flex flex-wrap items-center gap-1 font-sans">
                  <Button
                    data-testid="ms-surface-distance-jump-a"
                    onClick={() => onJumpToLps(surfaceDistanceReport.pointA)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    <CrosshairIcon aria-hidden="true" className="size-3" />
                    <span>{zh ? '定位点 A' : 'Point A'}</span>
                  </Button>
                  <Button
                    data-testid="ms-surface-distance-jump-b"
                    onClick={() => onJumpToLps(surfaceDistanceReport.pointB)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    <CrosshairIcon aria-hidden="true" className="size-3" />
                    <span>{zh ? '定位点 B' : 'Point B'}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Vascular Territory Partitioning (vascular.territory) */}
      {!readOnly && onComputeVascularTerritory && activeSegmentationRef && segments.length >= 3 ? (
        <div className="space-y-2 rounded-md border p-2.5" data-testid="ms-vascular-territory-section">
          <div className="font-semibold text-foreground">
            {zh ? '血管流域分区 (Voronoi)' : 'Vascular Territory'}
          </div>
          <div className="space-y-1">
            <span className="text-[11px] text-muted-foreground">{zh ? '实质器官图层' : 'Organ Parenchyma'}</span>
            <Select onValueChange={v => { if (v) setOrganSegId(v) }} value={effectiveOrganId}>
              <SelectTrigger aria-label={zh ? '器官图层' : 'Organ segment'} className="h-7 text-xs" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {segments.map(s => <SelectItem key={s.segmentId} value={s.segmentId}>{s.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <span className="text-[11px] text-muted-foreground">{zh ? '选择 ≥ 2 支血管分支' : 'Select >= 2 vessels'}</span>
            <div className="flex flex-wrap gap-1">
              {segments.filter(s => s.segmentId !== effectiveOrganId).map(s => {
                const picked = validVesselIds.includes(s.segmentId)
                return (
                  <Button
                    data-testid={`ms-vessel-pick-${s.segmentId}`}
                    key={s.segmentId}
                    onClick={() => setVesselSegIds(prev => (
                      prev.includes(s.segmentId) ? prev.filter(id => id !== s.segmentId) : [...prev, s.segmentId]
                    ))}
                    size="xs"
                    type="button"
                    variant={picked ? 'secondary' : 'outline'}
                  >
                    {s.label}
                  </Button>
                )
              })}
            </div>
          </div>
          <Button
            agentResponsibility
            className="w-full"
            data-testid="ms-vascular-territory-btn"
            disabled={territoryBusy || !effectiveOrganId || validVesselIds.length < 2}
            onClick={() => onComputeVascularTerritory(effectiveOrganId, validVesselIds)}
            size="xs"
            type="button"
            variant="outline"
          >
            {territoryBusy ? <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" /> : null}
            <span>{zh ? '计算供血/回流流域' : 'Partition Territories'}</span>
          </Button>
          {territoryReport ? (
            <div className="space-y-1" data-testid="ms-vascular-territory-result">
              {territoryReport.territories.map(t => (
                <div className="flex items-center justify-between gap-2 rounded bg-muted/30 px-2 py-1 text-[10px] font-mono tabular-nums" key={t.territorySegmentId}>
                  <span className="truncate font-sans text-foreground">{t.territoryLabel}</span>
                  <span className="shrink-0 text-foreground">{t.volumeMl.toFixed(1)} mL ({(t.fractionOfOrgan * 100).toFixed(1)}%)</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 3D Distance Measurements */}
      <div className="space-y-2 rounded-md border p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">
            {zh ? `直线测距记录 (${measurements.length})` : `Distance Measurements (${measurements.length})`}
          </span>
        </div>
        {measurements.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {zh ? '使用视口上方「直线测距」工具在任意切片点击两点即可测量 LPS 空间距离。' : 'Use the ruler tool on any slice to measure LPS distance.'}
          </p>
        ) : (
          <div className="space-y-1">
            {measurements.map(m => (
              <div
                className="flex items-center justify-between gap-1.5 rounded border px-2 py-1 text-[11px]"
                key={m.id}
              >
                <span className="font-mono font-medium text-foreground tabular-nums">
                  {m.label} · {m.distanceMm.toFixed(1)} mm
                </span>
                <div className="flex items-center gap-0.5">
                  <Button
                    aria-label={zh ? '定位到测量平面' : 'Jump to measurement'}
                    onClick={() => onJumpToMeasurement(m)}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <CrosshairIcon aria-hidden="true" className="size-3" />
                  </Button>
                  <Button
                    aria-label={zh ? '删除测量' : 'Delete measurement'}
                    onClick={() => onDeleteMeasurement(m.id)}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <Trash2Icon aria-hidden="true" className="size-3 text-muted-foreground" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
