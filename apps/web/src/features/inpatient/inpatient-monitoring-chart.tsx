import type { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import type {
  InpatientDailyFluidBalance,
  InpatientGlucoseReading,
  InpatientMonitoringEventMarker,
  InpatientVitalSignsHistoryItem,
} from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import { Chart, registerables, type ChartConfiguration, type Plugin } from 'chart.js'
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  PrinterIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { z } from 'zod'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { useInpatientChartPalette, type InpatientChartPalette } from './inpatient-chart-theme.ts'
import {
  consciousnessLabel,
  formatShortShanghaiDay,
  glucoseFlagClass,
  glucoseFlagLabel,
  glucoseSlotLabel,
  mewsBadgeClass,
  mewsRiskLabel,
  oxygenSupportLabel,
  shiftLabel,
} from './inpatient-monitoring-labels.ts'
import {
  MONITORING_TRACK_REGISTRY,
  buildMonitoringTimelineLanes,
  extractLongitudinalLabSeries,
  resolveTrackVisible,
  useMonitoringTrackPrefsStore,
  type InpatientMarSwimlaneItem,
  type LongitudinalLabSeries,
  type MonitoringTrackDataContext,
  type MonitoringTrackId,
} from './inpatient-monitoring-track-registry.ts'

export type { InpatientMarSwimlaneItem } from './inpatient-monitoring-track-registry.ts'

Chart.register(...registerables)

interface ChartProps {
  dailyFluidBalances?: readonly InpatientDailyFluidBalance[] | undefined
  events: readonly InpatientMonitoringEventMarker[]
  glucoseReadings?: readonly InpatientGlucoseReading[] | undefined
  investigations?: z.infer<typeof inpatientInvestigationsSchema> | undefined
  locale: WorkspaceLocale
  marExecutions?: readonly InpatientMarSwimlaneItem[] | undefined
  onAskAi?: ((prompt: string) => void) | undefined
  vitals: readonly InpatientVitalSignsHistoryItem[]
  windowBounds?: { readonly minTs?: number | undefined; readonly maxTs?: number | undefined } | undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function resolveShanghaiHour(iso: string): number {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return 8
  const shanghaiMs = date.getTime() + 8 * 3_600_000
  return new Date(shanghaiMs).getUTCHours()
}

function resolveSixSlotIndex(iso: string): number {
  const hour = resolveShanghaiHour(iso)
  // 02 (0-3), 06 (4-7), 10 (8-11), 14 (12-15), 18 (16-19), 22 (20-23)
  return clamp(Math.floor(hour / 4), 0, 5)
}

interface BandGuide {
  readonly color: string
  readonly max: number
  readonly min: number
  readonly yAxisId: string
}

interface LineGuide {
  readonly color: string
  readonly dash?: readonly number[] | undefined
  readonly label?: string | undefined
  readonly value: number
  readonly yAxisId: string
}

function createClinicalGuidesPlugin(options: {
  readonly bands?: readonly BandGuide[] | undefined
  readonly lines?: readonly LineGuide[] | undefined
  readonly textColor: string
}): Plugin {
  return {
    id: 'clinmeshClinicalGuides',
    beforeDatasetsDraw(chart) {
      const { chartArea, ctx, scales } = chart
      if (!chartArea) return
      ctx.save()
      for (const band of options.bands ?? []) {
        const scale = scales[band.yAxisId]
        if (!scale) continue
        const yTop = Math.max(chartArea.top, scale.getPixelForValue(band.max))
        const yBottom = Math.min(chartArea.bottom, scale.getPixelForValue(band.min))
        if (yBottom <= yTop) continue
        ctx.fillStyle = band.color
        ctx.fillRect(chartArea.left, yTop, chartArea.right - chartArea.left, yBottom - yTop)
      }
      for (const line of options.lines ?? []) {
        const scale = scales[line.yAxisId]
        if (!scale) continue
        const y = scale.getPixelForValue(line.value)
        if (y < chartArea.top || y > chartArea.bottom) continue
        ctx.beginPath()
        ctx.strokeStyle = line.color
        ctx.lineWidth = 1.2
        ctx.setLineDash([...(line.dash ?? [4, 3])])
        ctx.moveTo(chartArea.left, y)
        ctx.lineTo(chartArea.right, y)
        ctx.stroke()
        if (line.label) {
          ctx.setLineDash([])
          ctx.fillStyle = options.textColor
          ctx.font = '10px sans-serif'
          ctx.textAlign = 'right'
          ctx.fillText(line.label, chartArea.right - 4, y - 3)
        }
      }
      ctx.restore()
    },
  }
}

function useChartCanvas(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  buildConfig: () => ChartConfiguration | null,
  deps: readonly unknown[],
): void {
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const config = buildConfig()
    if (!config) return
    const chart = new Chart(ctx, config)
    return () => {
      chart.destroy()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}

function mewsPointColor(level: InpatientVitalSignsHistoryItem['mews']['riskLevel'], palette: InpatientChartPalette): string {
  switch (level) {
    case 'high':
      return palette.destructive
    case 'medium':
      return palette.warning
    case 'watch':
      return palette.info
    default:
      return palette.success
  }
}

/** Clinician switchboard popover for toggling core & specialty pluggable monitoring tracks. */
export function MonitoringTracksPopover({
  locale,
  trackContext,
}: {
  locale: WorkspaceLocale
  trackContext: MonitoringTrackDataContext
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const overrides = useMonitoringTrackPrefsStore(s => s.overrides)
  const setTrackVisible = useMonitoringTrackPrefsStore(s => s.setTrackVisible)
  const resetDefaults = useMonitoringTrackPrefsStore(s => s.resetDefaults)

  const items = useMemo(
    () => MONITORING_TRACK_REGISTRY.map((def) => {
      const hasData = def.hasData(trackContext)
      const visible = resolveTrackVisible(def, hasData, overrides)
      return { def, hasData, visible }
    }),
    [overrides, trackContext],
  )

  const visibleCount = items.filter(item => item.visible).length
  const coreItems = items.filter(item => item.def.group === 'core')
  const extendedItems = items.filter(item => item.def.group === 'extended')
  const hasCustomOverrides = Object.keys(overrides).length > 0

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            className="h-6 gap-1 px-2 text-[11px]"
            data-testid="monitoring-tracks-toggle"
            size="xs"
            type="button"
            variant="outline"
          />
        }
      >
        <SlidersHorizontalIcon aria-hidden="true" className="size-3" />
        <span className="tabular-nums">
          {t(`轨道显示 (${visibleCount}/${items.length})`, `Tracks (${visibleCount}/${items.length})`)}
        </span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-2.5 p-3">
        <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
          <PopoverTitle className="text-xs font-semibold">
            {t('监测轨道显隐配置', 'Monitoring track controls')}
          </PopoverTitle>
          <Button
            className="h-6 gap-1 px-2 text-[11px]"
            data-testid="monitoring-tracks-reset"
            disabled={!hasCustomOverrides}
            size="xs"
            type="button"
            variant="ghost"
            onClick={resetDefaults}
          >
            <RotateCcwIcon aria-hidden="true" className="size-3" />
            <span>{t('恢复默认', 'Reset')}</span>
          </Button>
        </div>

        <div className="max-h-[min(70vh,520px)] space-y-3 overflow-y-auto pr-0.5">
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-muted-foreground">
            {t('基础监护轨', 'Core telemetry tracks')}
          </p>
          <div className="space-y-1.5">
            {coreItems.map(({ def, hasData, visible }) => {
              const title = zh ? def.titleZh : def.titleEn
              return (
                <label
                  key={def.id}
                  className={cn(
                    'flex cursor-pointer items-start gap-2 rounded-md border border-border/70 px-2 py-1.5 text-xs transition-colors hover:bg-muted/40',
                    def.locked && 'cursor-default opacity-80',
                  )}
                  data-testid={`monitoring-track-item-${def.id}`}
                >
                  <Checkbox
                    aria-label={title}
                    checked={visible}
                    className="mt-0.5"
                    disabled={def.locked === true}
                    onCheckedChange={(checked) => setTrackVisible(def.id, checked)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
                      <Badge
                        className={cn(
                          'shrink-0 text-[10px]',
                          def.locked
                            ? 'border-info/40 bg-info/10 text-info'
                            : hasData
                              ? 'border-success/40 bg-success/10 text-success'
                              : 'text-muted-foreground',
                        )}
                        variant="outline"
                      >
                        {def.locked ? t('常驻', 'Pinned') : hasData ? t('有数据', 'Data') : t('暂无数据', 'Empty')}
                      </Badge>
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {zh ? def.descriptionZh : def.descriptionEn}
                    </p>
                  </div>
                </label>
              )
            })}
          </div>
        </div>

        <div className="space-y-2 border-t border-border pt-2">
          <p className="text-[11px] font-medium text-muted-foreground">
            {t('专科扩展轨 · 有数据自动呈现', 'Specialty pluggable tracks · auto-shown when present')}
          </p>
          <div className="space-y-1.5">
            {extendedItems.map(({ def, hasData, visible }) => {
              const title = zh ? def.titleZh : def.titleEn
              const rec = zh ? def.recommendedForZh : def.recommendedForEn
              return (
                <label
                  key={def.id}
                  className="flex cursor-pointer items-start gap-2 rounded-md border border-border/70 px-2 py-1.5 text-xs transition-colors hover:bg-muted/40"
                  data-testid={`monitoring-track-item-${def.id}`}
                >
                  <Checkbox
                    aria-label={title}
                    checked={visible}
                    className="mt-0.5"
                    onCheckedChange={(checked) => setTrackVisible(def.id, checked)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
                      <Badge
                        className={cn(
                          'shrink-0 text-[10px]',
                          hasData
                            ? 'border-success/40 bg-success/10 text-success'
                            : 'text-muted-foreground',
                        )}
                        variant="outline"
                      >
                        {hasData ? t('有数据', 'Data') : t('暂无数据', 'Empty')}
                      </Badge>
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {rec ? `${rec} · ` : ''}{zh ? def.descriptionZh : def.descriptionEn}
                    </p>
                  </div>
                </label>
              )
            })}
          </div>
        </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Extension Track: Pain NRS (0–10) curve with moderate (≥4) and severe (≥7) clinical guides. */
function InpatientPainNrsTrack({
  locale,
  onSelectRevision,
  selectedRevision,
  vitals,
}: {
  locale: WorkspaceLocale
  onSelectRevision: (revision: number) => void
  selectedRevision: number | null
  vitals: readonly InpatientVitalSignsHistoryItem[]
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const painPoints = useMemo(
    () => vitals.filter((v): v is InpatientVitalSignsHistoryItem & { painNrs: number } => v.painNrs !== undefined),
    [vitals],
  )
  const latest = painPoints.at(-1)

  useChartCanvas(
    canvasRef,
    () => {
      if (painPoints.length === 0) return null
      return {
        data: {
          datasets: [
            {
              backgroundColor: palette.warningSoft,
              borderColor: palette.warning,
              borderWidth: 2,
              data: painPoints.map(v => v.painNrs),
              fill: true,
              label: t('疼痛评分 (NRS)', 'Pain score (NRS)'),
              pointBackgroundColor: painPoints.map(v => (
                v.painNrs >= 7 ? palette.destructive : v.painNrs >= 4 ? palette.warning : palette.success
              )),
              pointBorderColor: painPoints.map(v => (
                v.revision === selectedRevision ? palette.foreground : palette.card
              )),
              pointBorderWidth: painPoints.map(v => (v.revision === selectedRevision ? 2.5 : 1.5)),
              pointRadius: painPoints.map(v => (v.revision === selectedRevision ? 6 : 4)),
              tension: 0.25,
            },
          ],
          labels: painPoints.map(v => formatShanghaiMinute(v.recordedAt).slice(5)),
        },
        options: {
          animation: false,
          interaction: { intersect: false, mode: 'index' },
          maintainAspectRatio: false,
          onClick: (_event, elements) => {
            const first = elements[0]
            if (first && painPoints[first.index]) onSelectRevision(painPoints[first.index]!.revision)
          },
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (ctx) => {
                  const pt = painPoints[ctx.dataIndex]
                  if (!pt) return ''
                  const sev = pt.painNrs >= 7 ? t('重度疼痛', 'Severe') : pt.painNrs >= 4 ? t('中度疼痛', 'Moderate') : t('轻度/无痛', 'Mild/None')
                  return `NRS ${pt.painNrs}/10 · ${sev}`
                },
              },
            },
          },
          responsive: true,
          scales: {
            x: {
              grid: { color: palette.grid },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0, maxTicksLimit: 10 },
            },
            y: {
              grid: { color: palette.grid },
              max: 10,
              min: 0,
              ticks: { color: palette.mutedForeground, font: { size: 10 }, stepSize: 2 },
            },
          },
        },
        plugins: [
          createClinicalGuidesPlugin({
            lines: [
              { color: palette.warning, dash: [3, 3], label: 'NRS 4', value: 4, yAxisId: 'y' },
              { color: palette.destructive, dash: [4, 3], label: 'NRS 7', value: 7, yAxisId: 'y' },
            ],
            textColor: palette.warning,
          }),
        ],
        type: 'line',
      }
    },
    [painPoints, palette, selectedRevision, zh],
  )

  return (
    <div className="rounded-lg border border-border bg-card p-3" data-testid="monitoring-track-pain-nrs">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="font-semibold text-foreground">{t('扩展轨 · 疼痛评分趋势 (NRS 0–10)', 'Extended · Pain score trend (NRS)')}</span>
        {latest ? (
          <Badge
            className={cn(
              'text-[10px] tabular-nums',
              latest.painNrs >= 7
                ? 'border-destructive/50 bg-destructive/15 text-destructive'
                : latest.painNrs >= 4
                  ? 'border-warning/50 bg-warning/15 text-warning'
                  : 'border-success/40 bg-success/10 text-success',
            )}
            variant="outline"
          >
            {t(`最新 NRS ${latest.painNrs}/10`, `Latest NRS ${latest.painNrs}/10`)}
          </Badge>
        ) : null}
      </div>
      {painPoints.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          {t('当前时间窗口尚无疼痛 NRS 评估记录。', 'No pain NRS scores in this window.')}
        </p>
      ) : (
        <div className="relative h-[138px] w-full">
          <canvas ref={canvasRef} />
        </div>
      )}
    </div>
  )
}

/** Extension Track: Longitudinal Numeric Key Labs curve with analyte switcher and normal reference band. */
function InpatientLabTrendTrack({
  locale,
  series,
}: {
  locale: WorkspaceLocale
  series: readonly LongitudinalLabSeries[]
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [selectedKey, setSelectedKey] = useState<string>('')

  const visibleSeries = useMemo(() => series.slice(0, 6), [series])
  const activeSeries = useMemo(
    () => visibleSeries.find(s => s.key === selectedKey) ?? visibleSeries[0] ?? null,
    [selectedKey, visibleSeries],
  )

  useChartCanvas(
    canvasRef,
    () => {
      if (!activeSeries || activeSeries.points.length === 0) return null
      const values = activeSeries.points.map(p => p.value)
      const minVal = Math.min(...values, ...(activeSeries.refLow !== null ? [activeSeries.refLow] : []))
      const maxVal = Math.max(...values, ...(activeSeries.refHigh !== null ? [activeSeries.refHigh] : []))
      const pad = Math.max((maxVal - minVal) * 0.2, maxVal * 0.1, 1)

      const bands: BandGuide[] = activeSeries.refLow !== null && activeSeries.refHigh !== null
        ? [{ color: palette.successSoft, max: activeSeries.refHigh, min: activeSeries.refLow, yAxisId: 'y' }]
        : []
      const lines: LineGuide[] = []
      if (activeSeries.refHigh !== null) {
        lines.push({ color: palette.warning, dash: [3, 3], label: `${activeSeries.refHigh}`, value: activeSeries.refHigh, yAxisId: 'y' })
      }
      if (activeSeries.refLow !== null && activeSeries.refLow > 0) {
        lines.push({ color: palette.info, dash: [3, 3], label: `${activeSeries.refLow}`, value: activeSeries.refLow, yAxisId: 'y' })
      }

      return {
        data: {
          datasets: [
            {
              borderColor: palette.primary,
              borderWidth: 2,
              data: values,
              label: activeSeries.unit ? `${activeSeries.display} (${activeSeries.unit})` : activeSeries.display,
              pointBackgroundColor: activeSeries.points.map(p => (
                p.interpretation === 'normal' ? palette.success : palette.destructive
              )),
              pointBorderColor: palette.card,
              pointBorderWidth: 1.5,
              pointRadius: 5,
              tension: 0.2,
            },
          ],
          labels: activeSeries.points.map(p => formatShanghaiMinute(p.issuedAt).slice(5)),
        },
        options: {
          animation: false,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (ctx) => {
                  const pt = activeSeries.points[ctx.dataIndex]
                  if (!pt) return ''
                  const refSuffix = activeSeries.refText ? ` · ${t('参考', 'Ref')} ${activeSeries.refText}` : ''
                  return `${pt.value}${activeSeries.unit ? ` ${activeSeries.unit}` : ''}${refSuffix}`
                },
              },
            },
          },
          responsive: true,
          scales: {
            x: {
              grid: { display: false },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 15, maxTicksLimit: 8 },
            },
            y: {
              grid: { color: palette.grid },
              suggestedMax: Math.ceil((maxVal + pad) * 10) / 10,
              suggestedMin: Math.max(0, Math.floor((minVal - pad) * 10) / 10),
              ticks: { color: palette.mutedForeground, font: { size: 10 } },
            },
          },
        },
        plugins: bands.length > 0 || lines.length > 0
          ? [createClinicalGuidesPlugin({ bands, lines, textColor: palette.warning })]
          : [],
        type: 'line',
      }
    },
    [activeSeries, palette, zh],
  )

  const latestPoint = activeSeries?.points.at(-1)
  const prevPoint = activeSeries && activeSeries.points.length >= 2 ? activeSeries.points.at(-2) : undefined
  const delta = latestPoint && prevPoint ? Number((latestPoint.value - prevPoint.value).toFixed(2)) : null

  return (
    <div className="rounded-lg border border-border bg-card p-3" data-testid="monitoring-track-key-labs">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-foreground">{t('扩展轨 · 关键检验纵向曲线', 'Extended · Longitudinal key labs')}</span>
        {activeSeries && latestPoint ? (
          <Badge
            className={cn(
              'text-[10px] tabular-nums',
              latestPoint.interpretation !== 'normal'
                ? 'border-warning/50 bg-warning/15 text-warning'
                : 'border-success/40 bg-success/10 text-success',
            )}
            variant="outline"
          >
            {activeSeries.display} {latestPoint.value}{activeSeries.unit ? ` ${activeSeries.unit}` : ''}
            {delta !== null && delta !== 0 ? ` (${delta > 0 ? `↑+${delta}` : `↓${delta}`})` : ''}
          </Badge>
        ) : null}
      </div>

      {visibleSeries.length === 0 || !activeSeries ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          {t('当前时间窗口暂无异常或多次复查数值检验。', 'No repeat or abnormal numeric labs in this window.')}
        </p>
      ) : (
        <div className="space-y-2">
          {visibleSeries.length > 1 ? (
            <ToggleGroup
              aria-label={t('选择纵向趋势检验指标', 'Select longitudinal lab analyte')}
              className="flex flex-wrap gap-1"
              data-view-switch=""
              size="sm"
              value={[activeSeries.key]}
              variant="outline"
              onValueChange={(vals) => {
                const next = vals[0]
                if (next) setSelectedKey(next)
              }}
            >
              {visibleSeries.map(item => (
                <ToggleGroupItem key={item.key} className="h-6 px-2 text-[11px]" value={item.key}>
                  {item.display}
                  {item.points.length >= 2 ? ` (${item.points.length})` : ''}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          ) : null}
          <div className="relative h-[138px] w-full">
            <canvas ref={canvasRef} />
          </div>
          {activeSeries.refText ? (
            <p className="text-[11px] tabular-nums text-muted-foreground">
              {t('参考区间：', 'Reference: ')}{activeSeries.refText}{activeSeries.unit ? ` ${activeSeries.unit}` : ''}
              {' · '}
              {t(`窗口内 ${activeSeries.points.length} 次结果`, `${activeSeries.points.length} results in window`)}
            </p>
          ) : null}
        </div>
      )}
    </div>
  )
}

export function InpatientMonitoringChart({
  dailyFluidBalances = [],
  events,
  glucoseReadings = [],
  investigations,
  locale,
  marExecutions = [],
  onAskAi,
  vitals,
  windowBounds,
}: ChartProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const overrides = useMonitoringTrackPrefsStore(s => s.overrides)
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null)
  const [breakdownOpen, setBreakdownOpen] = useState(true)

  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const spo2CanvasRef = useRef<HTMLCanvasElement | null>(null)
  const mewsCanvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const latest = vitals.at(-1)?.revision ?? null
    setSelectedRevision(current => (vitals.some(v => v.revision === current) ? current : latest))
  }, [vitals])

  const labSeries = useMemo(
    () => extractLongitudinalLabSeries(investigations, windowBounds),
    [investigations, windowBounds],
  )

  const timelineLanes = useMemo(
    () => buildMonitoringTimelineLanes({ events, investigations, marExecutions, windowBounds, zh }),
    [events, investigations, marExecutions, windowBounds, zh],
  )

  const trackContext = useMemo<MonitoringTrackDataContext>(() => ({
    dailyFluidBalances,
    events,
    glucoseReadings,
    labSeries,
    marExecutions,
    timelineLanesCount: timelineLanes.length,
    vitals,
  }), [dailyFluidBalances, events, glucoseReadings, labSeries, marExecutions, timelineLanes.length, vitals])

  const trackVisibility = useMemo(() => {
    const map: Record<MonitoringTrackId, boolean> = {
      'fluid-io': false,
      'key-labs': false,
      'mews-trend': true,
      'pain-nrs': false,
      'poct-glucose': false,
      'spo2-rr': true,
      'timeline-events': true,
      'vitals-core': true,
    }
    for (const def of MONITORING_TRACK_REGISTRY) {
      map[def.id] = resolveTrackVisible(def, def.hasData(trackContext), overrides)
    }
    return map
  }, [overrides, trackContext])

  const labels = useMemo(
    () => vitals.map(item => formatShanghaiMinute(item.recordedAt).slice(5)),
    [vitals],
  )

  const activePoint = useMemo(
    () => vitals.find(v => v.revision === selectedRevision) ?? vitals.at(-1) ?? null,
    [selectedRevision, vitals],
  )

  const selectedIndex = useMemo(
    () => (activePoint ? vitals.findIndex(v => v.revision === activePoint.revision) : -1),
    [activePoint, vitals],
  )

  // Track 1: Dual Y-axis Temp (°C) + HR (bpm) + Floating BP Range Bars
  useChartCanvas(
    mainCanvasRef,
    () => {
      if (vitals.length === 0) return null
      return {
        data: {
          datasets: [
            {
              backgroundColor: palette.primarySoft,
              barThickness: vitals.length > 12 ? 9 : 14,
              borderColor: palette.primary,
              borderRadius: 3,
              borderSkipped: false,
              borderWidth: 1,
              data: vitals.map(v => [v.bloodPressure.diastolicMmHg, v.bloodPressure.systolicMmHg]),
              label: t('血压 SBP–DBP (mmHg)', 'BP SBP–DBP (mmHg)'),
              order: 3,
              type: 'bar',
              yAxisID: 'yBpHr',
            },
            {
              backgroundColor: palette.destructive,
              borderColor: palette.destructive,
              borderWidth: 2.2,
              data: vitals.map(v => v.pulseBpm),
              label: t('心率 HR (bpm)', 'HR (bpm)'),
              order: 1,
              pointBackgroundColor: vitals.map((_, idx) => (idx === selectedIndex ? palette.card : palette.destructive)),
              pointBorderColor: palette.destructive,
              pointBorderWidth: vitals.map((_, idx) => (idx === selectedIndex ? 2.5 : 1.5)),
              pointRadius: vitals.map((_, idx) => (idx === selectedIndex ? 6 : 3.8)),
              tension: 0.25,
              type: 'line',
              yAxisID: 'yBpHr',
            },
            {
              backgroundColor: palette.info,
              borderColor: palette.info,
              borderWidth: 2,
              data: vitals.map(v => v.temperatureC),
              label: t('体温 Temp (°C)', 'Temp (°C)'),
              order: 2,
              pointBackgroundColor: vitals.map((_, idx) => (idx === selectedIndex ? palette.card : palette.info)),
              pointBorderColor: palette.info,
              pointBorderWidth: vitals.map((_, idx) => (idx === selectedIndex ? 2.5 : 1.5)),
              pointRadius: vitals.map((_, idx) => (idx === selectedIndex ? 6 : 3.8)),
              tension: 0.25,
              type: 'line',
              yAxisID: 'yTemp',
            },
          ],
          labels,
        },
        options: {
          animation: false,
          interaction: { intersect: false, mode: 'index' },
          maintainAspectRatio: false,
          onClick: (_event, elements) => {
            const first = elements[0]
            if (first && vitals[first.index]) {
              setSelectedRevision(vitals[first.index]!.revision)
            }
          },
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: palette.foreground,
              bodyColor: palette.card,
              callbacks: {
                label: (ctx) => {
                  const v = vitals[ctx.dataIndex]
                  if (!v) return ''
                  if (ctx.datasetIndex === 0) {
                    return `${t('血压', 'BP')}: ${v.bloodPressure.systolicMmHg}/${v.bloodPressure.diastolicMmHg} mmHg`
                  }
                  if (ctx.datasetIndex === 1) {
                    return `${t('心率', 'HR')}: ${v.pulseBpm} bpm`
                  }
                  return `${t('体温', 'Temp')}: ${v.temperatureC.toFixed(1)} °C`
                },
              },
              titleColor: palette.card,
            },
          },
          responsive: true,
          scales: {
            x: {
              grid: { color: palette.grid },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0, maxTicksLimit: 10 },
            },
            yBpHr: {
              grid: { color: palette.grid },
              max: 190,
              min: 40,
              position: 'right',
              ticks: { color: palette.mutedForeground, font: { size: 10 }, stepSize: 30 },
              title: { color: palette.mutedForeground, display: true, font: { size: 10 }, text: 'HR / BP' },
            },
            yTemp: {
              grid: { drawOnChartArea: false },
              max: 40.0,
              min: 35.0,
              position: 'left',
              ticks: { color: palette.info, font: { size: 10 }, stepSize: 1 },
              title: { color: palette.info, display: true, font: { size: 10 }, text: '°C' },
            },
          },
        },
        plugins: [
          createClinicalGuidesPlugin({
            bands: [{ color: palette.successSoft, max: 100, min: 60, yAxisId: 'yBpHr' }],
            lines: [
              { color: palette.warning, dash: [4, 3], label: '38.5°C', value: 38.5, yAxisId: 'yTemp' },
            ],
            textColor: palette.warning,
          }),
        ],
        type: 'bar',
      }
    },
    [labels, palette, selectedIndex, vitals, zh],
  )

  // Track 2: SpO2 (%) + RR (/min)
  useChartCanvas(
    spo2CanvasRef,
    () => {
      if (vitals.length === 0 || !trackVisibility['spo2-rr']) return null
      return {
        data: {
          datasets: [
            {
              backgroundColor: palette.infoSoft,
              borderColor: palette.info,
              borderWidth: 2,
              data: vitals.map(v => v.oxygenSaturationPct),
              fill: true,
              label: 'SpO₂ (%)',
              pointRadius: 3.5,
              tension: 0.25,
              yAxisID: 'ySpo2',
            },
            {
              borderColor: palette.warning,
              borderDash: [4, 3],
              borderWidth: 1.8,
              data: vitals.map(v => v.respirationBpm),
              label: t('呼吸 RR (/min)', 'RR (/min)'),
              pointRadius: 3,
              tension: 0.25,
              yAxisID: 'yRr',
            },
          ],
          labels,
        },
        options: {
          animation: false,
          interaction: { intersect: false, mode: 'index' },
          maintainAspectRatio: false,
          onClick: (_event, elements) => {
            const first = elements[0]
            if (first && vitals[first.index]) setSelectedRevision(vitals[first.index]!.revision)
          },
          plugins: { legend: { display: false } },
          responsive: true,
          scales: {
            x: {
              grid: { color: palette.grid },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0, maxTicksLimit: 8 },
            },
            yRr: {
              grid: { drawOnChartArea: false },
              max: 32,
              min: 8,
              position: 'right',
              ticks: { color: palette.warning, font: { size: 10 }, stepSize: 6 },
            },
            ySpo2: {
              grid: { color: palette.grid },
              max: 100,
              min: 86,
              position: 'left',
              ticks: { color: palette.info, font: { size: 10 }, stepSize: 4 },
            },
          },
        },
        plugins: [
          createClinicalGuidesPlugin({
            lines: [{ color: palette.destructive, dash: [3, 3], label: '94%', value: 94, yAxisId: 'ySpo2' }],
            textColor: palette.destructive,
          }),
        ],
        type: 'line',
      }
    },
    [labels, palette, trackVisibility['spo2-rr'], vitals, zh],
  )

  // Track 3: MEWS Stepped Trend
  useChartCanvas(
    mewsCanvasRef,
    () => {
      if (vitals.length === 0 || !trackVisibility['mews-trend']) return null
      return {
        data: {
          datasets: [
            {
              backgroundColor: palette.warningSoft,
              borderColor: palette.warning,
              borderWidth: 2,
              data: vitals.map(v => v.mews.total),
              fill: true,
              label: 'MEWS',
              pointBackgroundColor: vitals.map(v => mewsPointColor(v.mews.riskLevel, palette)),
              pointBorderColor: vitals.map(v => mewsPointColor(v.mews.riskLevel, palette)),
              pointRadius: vitals.map((_, idx) => (idx === selectedIndex ? 6 : 4)),
              stepped: 'after',
            },
          ],
          labels,
        },
        options: {
          animation: false,
          interaction: { intersect: false, mode: 'index' },
          maintainAspectRatio: false,
          onClick: (_event, elements) => {
            const first = elements[0]
            if (first && vitals[first.index]) setSelectedRevision(vitals[first.index]!.revision)
          },
          plugins: { legend: { display: false } },
          responsive: true,
          scales: {
            x: {
              grid: { color: palette.grid },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0, maxTicksLimit: 8 },
            },
            y: {
              grid: { color: palette.grid },
              max: 8,
              min: 0,
              ticks: { color: palette.mutedForeground, font: { size: 10 }, stepSize: 2 },
            },
          },
        },
        plugins: [
          createClinicalGuidesPlugin({
            lines: [{ color: palette.destructive, dash: [4, 3], label: 'MEWS 4', value: 4, yAxisId: 'y' }],
            textColor: palette.destructive,
          }),
        ],
        type: 'line',
      }
    },
    [labels, palette, selectedIndex, trackVisibility['mews-trend'], vitals],
  )

  if (vitals.length === 0 || activePoint === null) {
    return (
      <div className="space-y-2">
        <div className="flex justify-end">
          <MonitoringTracksPopover locale={locale} trackContext={trackContext} />
        </div>
        <div className="rounded-lg border border-dashed bg-muted/20 px-4 py-8 text-center text-sm text-muted-foreground">
          {t('当前时间窗口尚无生命体征记录，可切换时间窗口或点击上方「录体征」登记测量值。', 'No vital sign readings in this time window yet.')}
        </div>
      </div>
    )
  }

  const breakdownAxes = [
    { key: 'sbp', label: t('收缩压', 'SBP'), score: activePoint.mews.breakdown.systolicBp, value: `${activePoint.bloodPressure.systolicMmHg} mmHg` },
    { key: 'hr', label: t('心率', 'HR'), score: activePoint.mews.breakdown.heartRate, value: `${activePoint.pulseBpm} bpm` },
    { key: 'rr', label: t('呼吸', 'RR'), score: activePoint.mews.breakdown.respiratoryRate, value: `${activePoint.respirationBpm} /min` },
    { key: 'temp', label: t('体温', 'Temp'), score: activePoint.mews.breakdown.temperature, value: `${activePoint.temperatureC.toFixed(1)} °C` },
    { key: 'avpu', label: t('意识', 'AVPU'), score: activePoint.mews.breakdown.consciousness, value: consciousnessLabel(activePoint.consciousness, locale) },
  ] as const

  const showSpo2Track = trackVisibility['spo2-rr']
  const showMewsTrack = trackVisibility['mews-trend']
  const activeExtendedTrackIds = (['pain-nrs', 'fluid-io', 'poct-glucose', 'key-labs'] as const).filter(
    id => trackVisibility[id],
  )
  const latestBalance = dailyFluidBalances.at(-1)
  const latestGlucose = glucoseReadings.at(-1)

  return (
    <div className="space-y-3">
      {/* Track 1: Main Temp + HR + BP Dual-Axis Chart (Core Pinned) */}
      <div className="rounded-lg border border-border bg-card p-3" data-testid="monitoring-track-vitals-core">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-semibold text-foreground">{t('轨道 1 · 体温 / 心率 / 血压区间', 'Track 1 · Temp / HR / BP range')}</span>
            <span className="inline-flex items-center gap-1">
              <span aria-hidden="true" className="inline-block size-2 rounded-full bg-info" />
              {t('体温 (°C)', 'Temp')}
            </span>
            <span className="inline-flex items-center gap-1">
              <span aria-hidden="true" className="inline-block size-2 rounded-full bg-destructive" />
              {t('心率 (bpm)', 'HR')}
            </span>
            <span className="inline-flex items-center gap-1">
              <span aria-hidden="true" className="inline-block h-2.5 w-1.5 rounded-xs bg-primary/60" />
              {t('血压区间 SBP–DBP', 'BP range')}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="tabular-nums">{t(`共 ${vitals.length} 次测量`, `${vitals.length} readings`)}</span>
            <MonitoringTracksPopover locale={locale} trackContext={trackContext} />
            {onAskAi ? (
              <Button
                className="h-6 gap-1 rounded-full border-info/40 bg-info/10 px-2 text-[11px] text-info hover:bg-info/20"
                size="xs"
                type="button"
                variant="outline"
                onClick={() => onAskAi(
                  t(
                    '请结合本患者住院以来的多班次生命体征变化（体温/心率/血压/血氧/MEWS）、出入量与关键临床事件，进行趋势研判并给出查房处置建议。',
                    'Analyze this inpatient multi-shift vitals, MEWS trend, fluid balance, and clinical events, and suggest rounding actions.',
                  ),
                )}
              >
                <SparklesIcon aria-hidden="true" className="size-3" />
                <span>{t('AI 趋势研判', 'AI trend analysis')}</span>
              </Button>
            ) : null}
          </div>
        </div>
        <div
          aria-label={t('住院生命体征趋势图（体温、心率、血压、血氧、MEWS 与临床事件）', 'Inpatient vital signs trend chart')}
          className="relative h-[200px] w-full"
          role="img"
        >
          <canvas ref={mainCanvasRef} />
        </div>
      </div>

      {/* Track 2 & 3: Synced SpO2/RR & MEWS Stepped Trend */}
      {(showSpo2Track || showMewsTrack) ? (
        <div className={cn('grid gap-3', showSpo2Track && showMewsTrack && 'lg:grid-cols-2')}>
          {showSpo2Track ? (
            <div className="rounded-lg border border-border bg-card p-3" data-testid="monitoring-track-spo2-rr">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{t('轨道 2 · 血氧 SpO₂ 与呼吸频率', 'Track 2 · SpO₂ & respiratory rate')}</span>
                <div className="flex items-center gap-2.5">
                  <span className="inline-flex items-center gap-1">
                    <span aria-hidden="true" className="inline-block size-2 rounded-full bg-info" />
                    SpO₂ (%)
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span aria-hidden="true" className="inline-block size-2 rounded-full bg-warning" />
                    RR (/min)
                  </span>
                </div>
              </div>
              <div className="relative h-[116px] w-full">
                <canvas ref={spo2CanvasRef} />
              </div>
            </div>
          ) : null}

          {showMewsTrack ? (
            <div className="rounded-lg border border-border bg-card p-3" data-testid="monitoring-track-mews-trend">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{t('轨道 3 · MEWS 早期预警阶梯曲线', 'Track 3 · MEWS early warning curve')}</span>
                <Badge className={cn('text-[10px] tabular-nums', mewsBadgeClass(activePoint.mews.riskLevel))} variant="outline">
                  {t('当前选中', 'Selected')} MEWS {activePoint.mews.total} · {mewsRiskLabel(activePoint.mews.riskLevel, locale)}
                </Badge>
              </div>
              <div className="relative h-[116px] w-full">
                <canvas ref={mewsCanvasRef} />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Track 4: Dynamic Chronological Clinical Events / MAR / Investigations Timeline */}
      {trackVisibility['timeline-events'] && timelineLanes.length > 0 ? (
        <div className="rounded-lg border border-border bg-muted/20 p-2.5 text-xs" data-testid="inpatient-monitoring-swimlane">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              {t('轨道 4 · 临床事件与用药时间轴', 'Track 4 · Events & medications')}
            </span>
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {t(`${timelineLanes.length} 类通道`, `${timelineLanes.length} lanes`)}
            </span>
          </div>

          <div className="space-y-1.5">
            {timelineLanes.map(lane => (
              <div key={lane.key} className="flex items-start gap-1.5">
                <span className="w-16 shrink-0 pt-0.5 text-[11px] font-medium text-muted-foreground">
                  {zh ? lane.labelZh : lane.labelEn}
                </span>
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  {lane.items.map((item) => {
                    const timeText = formatShanghaiMinute(item.occurredAt).slice(5)
                    const pillClass = item.badgeKind === 'admitted'
                      ? 'border-border bg-card text-foreground'
                      : item.badgeKind === 'procedure'
                        ? 'border-warning/50 bg-warning/15 text-warning'
                        : item.badgeKind === 'med-done'
                          ? 'border-success/45 bg-success/15 text-success'
                          : item.badgeKind === 'med-pending'
                            ? 'border-info/45 border-dashed bg-info/10 text-info'
                            : item.badgeKind === 'lab-abnormal'
                              ? 'border-warning/50 bg-warning/15 text-warning'
                              : 'border-border bg-card text-muted-foreground'
                    const marker = item.badgeKind === 'admitted'
                      ? '●'
                      : item.badgeKind === 'procedure'
                        ? '★'
                        : item.badgeKind === 'med-done'
                          ? '✓'
                          : item.badgeKind === 'med-pending'
                            ? '◷'
                            : item.badgeKind === 'lab-abnormal'
                              ? '!'
                              : '◆'
                    return (
                      <span
                        key={item.id}
                        className={cn(
                          'inline-flex max-w-full items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[11px] font-medium',
                          pillClass,
                        )}
                        title={`${timeText} · ${item.label}`}
                      >
                        <span className="shrink-0 font-mono text-[10px] tabular-nums opacity-75">{timeText}</span>
                        <span aria-hidden="true" className="shrink-0">{marker}</span>
                        <span className="min-w-0 truncate">{item.label}</span>
                      </span>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Pluggable Extension Tracks (Pain NRS / 24h Fluid I/O / POCT Glucose / Key Labs) */}
      {activeExtendedTrackIds.length > 0 ? (
        <div className={cn('grid gap-3', activeExtendedTrackIds.length > 1 && 'lg:grid-cols-2')}>
          {trackVisibility['pain-nrs'] ? (
            <InpatientPainNrsTrack
              locale={locale}
              onSelectRevision={setSelectedRevision}
              selectedRevision={activePoint.revision}
              vitals={vitals}
            />
          ) : null}

          {trackVisibility['fluid-io'] ? (
            <div className="rounded-lg border border-border bg-card p-3" data-testid="monitoring-track-fluid-io">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{t('扩展轨 · 24h 出入量与净平衡曲线', 'Extended · 24h fluid I/O & net balance')}</span>
                {latestBalance ? (
                  <Badge
                    className={cn(
                      'text-[10px] tabular-nums',
                      latestBalance.oliguriaAlert || latestBalance.balanceAlert !== 'none'
                        ? 'border-warning/50 bg-warning/15 text-warning'
                        : 'border-border bg-muted/40 text-foreground',
                    )}
                    variant="outline"
                  >
                    {formatShortShanghaiDay(latestBalance.businessDay)} {t('净', 'Net')} {latestBalance.netBalanceMl >= 0 ? '+' : ''}{latestBalance.netBalanceMl} mL
                  </Badge>
                ) : null}
              </div>
              {dailyFluidBalances.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  {t('当前时间窗口暂无 24h 出入量汇总。', 'No fluid balance records in this window.')}
                </p>
              ) : (
                <InpatientFluidIoChart balances={dailyFluidBalances} embedded locale={locale} />
              )}
            </div>
          ) : null}

          {trackVisibility['poct-glucose'] ? (
            <div className="rounded-lg border border-border bg-card p-3" data-testid="monitoring-track-poct-glucose">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{t('扩展轨 · 床旁血糖趋势 (POCT)', 'Extended · Bedside POCT glucose')}</span>
                {latestGlucose ? (
                  <Badge className={cn('text-[10px] tabular-nums', glucoseFlagClass(latestGlucose.flag))} variant="outline">
                    {latestGlucose.valueMmolL.toFixed(1)} mmol/L · {glucoseFlagLabel(latestGlucose.flag, locale)}
                  </Badge>
                ) : null}
              </div>
              {glucoseReadings.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  {t('当前时间窗口暂无床旁血糖记录。', 'No POCT glucose readings in this window.')}
                </p>
              ) : (
                <InpatientGlucoseChart embedded locale={locale} readings={glucoseReadings} />
              )}
            </div>
          ) : null}

          {trackVisibility['key-labs'] ? (
            <InpatientLabTrendTrack locale={locale} series={labSeries} />
          ) : null}
        </div>
      ) : null}

      {/* Selected Timepoint Snapshot + Compact Stepper + Expandable 5-Axis MEWS Breakdown */}
      <div className="rounded-lg border border-border bg-muted/20 p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">
              {formatShanghaiMinute(activePoint.recordedAt).slice(5)} · {shiftLabel(activePoint.shiftCode, locale)}
            </span>
            <Badge className={cn('tabular-nums', mewsBadgeClass(activePoint.mews.riskLevel))} variant="outline">
              MEWS {activePoint.mews.total} · {mewsRiskLabel(activePoint.mews.riskLevel, locale)}
            </Badge>
            {activePoint.mews.singleParameterCritical ? (
              <Badge variant="destructive">{t('单项危急 ≥3 分', 'Single-param ≥3')}</Badge>
            ) : null}
            <span className="text-muted-foreground">
              {oxygenSupportLabel(activePoint.oxygenSupport, locale)}
              {activePoint.painNrs !== undefined ? ` · NRS ${activePoint.painNrs}/10` : ''}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {vitals.length > 1 ? (
              <div className="flex items-center gap-1">
                <Button
                  aria-label={t('上一次测量', 'Previous reading')}
                  className="h-6 px-1.5"
                  data-testid="vital-point-prev"
                  disabled={selectedIndex <= 0}
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (selectedIndex > 0) setSelectedRevision(vitals[selectedIndex - 1]!.revision)
                  }}
                >
                  <ChevronLeftIcon aria-hidden="true" className="size-3" />
                </Button>
                <span className="px-1 font-mono text-[11px] tabular-nums text-muted-foreground" data-testid="vital-point-indicator">
                  {t(`第 ${selectedIndex + 1} / ${vitals.length} 次`, `${selectedIndex + 1} / ${vitals.length}`)}
                </span>
                <Button
                  aria-label={t('下一次测量', 'Next reading')}
                  className="h-6 px-1.5"
                  data-testid="vital-point-next"
                  disabled={selectedIndex >= vitals.length - 1}
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (selectedIndex < vitals.length - 1) setSelectedRevision(vitals[selectedIndex + 1]!.revision)
                  }}
                >
                  <ChevronRightIcon aria-hidden="true" className="size-3" />
                </Button>
                {selectedIndex < vitals.length - 1 ? (
                  <Button
                    className="h-6 px-1.5 text-[11px]"
                    size="xs"
                    type="button"
                    variant="ghost"
                    onClick={() => setSelectedRevision(vitals.at(-1)!.revision)}
                  >
                    {t('最新', 'Latest')}
                  </Button>
                ) : null}
              </div>
            ) : null}
            <Button
              className="h-6 gap-1 px-2 text-[11px]"
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => setBreakdownOpen(prev => !prev)}
            >
              <span>{t('MEWS 五维拆解', 'MEWS 5-axis')}</span>
              {breakdownOpen ? <ChevronUpIcon aria-hidden="true" className="size-3" /> : <ChevronDownIcon aria-hidden="true" className="size-3" />}
            </Button>
          </div>
        </div>

        {breakdownOpen ? (
          <div className="mt-2.5 grid grid-cols-2 gap-1.5 sm:grid-cols-5" data-testid="mews-breakdown-grid">
            {breakdownAxes.map(axis => (
              <div
                key={axis.key}
                className={cn(
                  'rounded-md border px-2 py-1.5',
                  axis.score >= 2
                    ? 'border-destructive/45 bg-destructive/10'
                    : axis.score === 1
                      ? 'border-warning/45 bg-warning/10'
                      : 'border-border bg-card',
                )}
              >
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span>{axis.label}</span>
                  <span
                    className={cn(
                      'font-mono font-bold tabular-nums',
                      axis.score >= 2 ? 'text-destructive' : axis.score === 1 ? 'text-warning' : 'text-success',
                    )}
                  >
                    +{axis.score}
                  </span>
                </div>
                <div className="mt-0.5 truncate font-semibold tabular-nums text-foreground">{axis.value}</div>
              </div>
            ))}
          </div>
        ) : null}

        {activePoint.mews.triggersZh.length > 0 ? (
          <p className="mt-2 text-[11px] text-warning">
            {t('触发因子：', 'Triggers: ')}
            {(zh ? activePoint.mews.triggersZh : activePoint.mews.triggersEn).join(' · ')}
          </p>
        ) : null}
        {activePoint.note ? (
          <p className="mt-1 text-[11px] text-muted-foreground">
            {activePoint.recordedByDisplay ?? activePoint.recordedBy}：{activePoint.note}
          </p>
        ) : null}
      </div>
    </div>
  )
}

const THREE_TEST_DAYS_PER_PAGE = 7

export interface InpatientThreeTestPrintMeta {
  readonly admittedAt?: string | undefined
  readonly ageLabel?: string | undefined
  readonly bedLabel?: string | undefined
  readonly genderLabel?: string | undefined
  readonly hospitalName?: string | undefined
  readonly inpatientNumber?: string | undefined
  readonly patientName: string
  readonly printedAt?: string | undefined
  readonly wardLabel?: string | undefined
}

/** Standard Chinese 7-day × 6-slot (02/06/10/14/18/22) Three-Test Sheet with week paging + A4 landscape print isolation. */
export function InpatientThreeTestSheet({
  businessDays,
  dailyFluidBalances,
  fluidBoundaryLabel,
  locale,
  printMeta,
  vitals,
}: {
  businessDays: readonly string[]
  dailyFluidBalances: readonly InpatientDailyFluidBalance[]
  fluidBoundaryLabel?: string | undefined
  locale: WorkspaceLocale
  printMeta?: InpatientThreeTestPrintMeta | undefined
  vitals: readonly InpatientVitalSignsHistoryItem[]
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const sheetCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const slots = ['02', '06', '10', '14', '18', '22'] as const

  const totalPages = Math.max(1, Math.ceil(businessDays.length / THREE_TEST_DAYS_PER_PAGE))
  const [pageIndex, setPageIndex] = useState(totalPages - 1)

  useEffect(() => {
    setPageIndex(current => clamp(current, 0, totalPages - 1))
  }, [totalPages])

  // Snap to latest week when the total number of weeks grows (e.g., switching to a multi-week patient).
  const prevTotalPagesRef = useRef(totalPages)
  useEffect(() => {
    if (totalPages !== prevTotalPagesRef.current) {
      prevTotalPagesRef.current = totalPages
      setPageIndex(totalPages - 1)
    }
  }, [totalPages])

  const effectivePage = clamp(pageIndex, 0, totalPages - 1)

  const days = useMemo(() => {
    if (businessDays.length === 0) return []
    const start = effectivePage * THREE_TEST_DAYS_PER_PAGE
    return businessDays.slice(start, start + THREE_TEST_DAYS_PER_PAGE)
  }, [businessDays, effectivePage])

  const matrix = useMemo(() => {
    const map = new Map<string, InpatientVitalSignsHistoryItem>()
    for (const v of vitals) {
      const slotIdx = resolveSixSlotIndex(v.recordedAt)
      map.set(`${v.businessDay}:${slotIdx}`, v)
    }
    return map
  }, [vitals])

  const fluidByDay = useMemo(
    () => new Map(dailyFluidBalances.map(b => [b.businessDay, b])),
    [dailyFluidBalances],
  )

  const slotColumns = useMemo(
    () => days.flatMap(day => slots.map((hour, slotIdx) => ({
      day,
      hour,
      key: `${day}:${slotIdx}`,
      label: `${formatShortShanghaiDay(day)} ${hour}`,
      reading: matrix.get(`${day}:${slotIdx}`) ?? null,
    }))),
    [days, matrix],
  )

  useChartCanvas(
    sheetCanvasRef,
    () => {
      if (slotColumns.length === 0) return null
      return {
        data: {
          datasets: [
            {
              borderColor: palette.info,
              borderWidth: 2,
              data: slotColumns.map(c => c.reading?.temperatureC ?? null),
              label: t('体温 (°C)', 'Temp (°C)'),
              pointRadius: 3.5,
              spanGaps: true,
              yAxisID: 'yT',
            },
            {
              borderColor: palette.destructive,
              borderWidth: 2,
              data: slotColumns.map(c => c.reading?.pulseBpm ?? null),
              label: t('脉搏 (bpm)', 'Pulse (bpm)'),
              pointRadius: 3.5,
              spanGaps: true,
              yAxisID: 'yP',
            },
          ],
          labels: slotColumns.map(c => (c.hour === '02' ? `${formatShortShanghaiDay(c.day)} 02` : c.hour)),
        },
        options: {
          animation: false,
          maintainAspectRatio: false,
          plugins: { legend: { display: true, labels: { color: palette.mutedForeground, font: { size: 10 } } } },
          responsive: true,
          scales: {
            x: {
              grid: { color: palette.grid },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0, maxTicksLimit: 14 },
            },
            yP: {
              grid: { drawOnChartArea: false },
              max: 160,
              min: 40,
              position: 'right',
              ticks: { color: palette.destructive, font: { size: 10 }, stepSize: 20 },
              title: { color: palette.destructive, display: true, font: { size: 10 }, text: 'P (bpm)' },
            },
            yT: {
              grid: { color: palette.grid },
              max: 40,
              min: 35,
              position: 'left',
              ticks: { color: palette.info, font: { size: 10 }, stepSize: 1 },
              title: { color: palette.info, display: true, font: { size: 10 }, text: 'T (°C)' },
            },
          },
        },
        plugins: [
          createClinicalGuidesPlugin({
            lines: [{ color: palette.destructive, dash: [3, 3], label: '37.0°C', value: 37.0, yAxisId: 'yT' }],
            textColor: palette.destructive,
          }),
        ],
        type: 'line',
      }
    },
    [palette, slotColumns, zh],
  )

  const handlePrintSheet = () => {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print()
    }
  }

  // Vector SVG geometry for instant, synchronous, 600-DPI A4 landscape print rendering (no async canvas PNG decode race)
  const printSvg = useMemo(() => {
    const W = 1040
    const H = 216
    const left = 54
    const right = 986
    const top = 24
    const bottom = 190
    const plotW = right - left
    const plotH = bottom - top
    const count = Math.max(1, slotColumns.length)
    const xForIndex = (idx: number) => left + ((idx + 0.5) / count) * plotW
    const yForTemp = (temp: number) => top + ((40 - clamp(temp, 35, 40)) / 5) * plotH
    const yForPulse = (pulse: number) => top + ((160 - clamp(pulse, 40, 160)) / 120) * plotH

    const tempPts = slotColumns.flatMap((col, idx) => (
      col.reading ? [{ idx, val: col.reading.temperatureC, x: xForIndex(idx), y: yForTemp(col.reading.temperatureC) }] : []
    ))
    const pulsePts = slotColumns.flatMap((col, idx) => (
      col.reading ? [{ idx, val: col.reading.pulseBpm, x: xForIndex(idx), y: yForPulse(col.reading.pulseBpm) }] : []
    ))
    return {
      H,
      W,
      bottom,
      left,
      plotH,
      plotW,
      pulsePath: pulsePts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '),
      pulsePts,
      right,
      tempPath: tempPts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '),
      tempPts,
      top,
      y37: yForTemp(37.0),
      yForPulse,
      yForTemp,
    }
  }, [slotColumns])

  const bpHalfDayCells = useMemo(
    () => days.flatMap((day) => {
      const amReading = matrix.get(`${day}:2`) ?? matrix.get(`${day}:1`) ?? matrix.get(`${day}:0`) ?? null
      const pmReading = matrix.get(`${day}:5`) ?? matrix.get(`${day}:4`) ?? matrix.get(`${day}:3`) ?? null
      return [
        { day, half: 'am' as const, isDayStart: true, key: `${day}:am`, reading: amReading },
        { day, half: 'pm' as const, isDayStart: false, key: `${day}:pm`, reading: pmReading },
      ]
    }),
    [days, matrix],
  )

  const weekRangeLabel = days.length > 0
    ? `${formatShortShanghaiDay(days[0]!)} ~ ${formatShortShanghaiDay(days.at(-1)!)}`
    : '—'
  const hospitalTitle = printMeta?.hospitalName ?? t('ClinMesh 医疗中心', 'ClinMesh Medical Center')

  return (
    <div className="space-y-3" data-testid="inpatient-three-test-sheet" data-three-test-sheet="printable">
      {/* Print-only formal hospital Three-Test Sheet header */}
      <header className="cm-three-test-print-only cm-three-test-print-header">
        <div className="cm-three-test-print-hospital">{hospitalTitle}</div>
        <div className="cm-three-test-print-subtitle">{t('住院体温单（三测单）', 'Inpatient Temperature & Vital Signs Sheet')}</div>
        <div className="cm-three-test-print-meta">
          <span>{t('姓名：', 'Patient: ')}{printMeta?.patientName ?? '—'}</span>
          {printMeta?.genderLabel ? <span>{t('性别：', 'Sex: ')}{printMeta.genderLabel}</span> : null}
          {printMeta?.ageLabel ? <span>{t('年龄：', 'Age: ')}{printMeta.ageLabel}</span> : null}
          {printMeta?.wardLabel ? <span>{t('病区：', 'Ward: ')}{printMeta.wardLabel}</span> : null}
          {printMeta?.bedLabel ? <span>{t('床号：', 'Bed: ')}{printMeta.bedLabel}</span> : null}
          {printMeta?.inpatientNumber ? <span>{t('住院号：', 'Inpatient No.: ')}{printMeta.inpatientNumber}</span> : null}
          {printMeta?.admittedAt ? <span>{t('入院：', 'Admitted: ')}{formatShanghaiMinute(printMeta.admittedAt)}</span> : null}
          <span>{t(`第 ${effectivePage + 1} / ${totalPages} 周（${weekRangeLabel}）`, `Wk ${effectivePage + 1}/${totalPages} (${weekRangeLabel})`)}</span>
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs" data-print-hide="">
        <span className="text-muted-foreground">
          {t('标准 6 时点（02 / 06 / 10 / 14 / 18 / 22）7 日/页体温脉搏曲线与日汇总三测表', 'Standard 6-slot (02–22) 7-day/page temperature & pulse sheet')}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            className="h-6 gap-0.5 px-2 text-[11px]"
            data-testid="three-test-prev-week"
            disabled={effectivePage <= 0}
            size="xs"
            type="button"
            variant="outline"
            onClick={() => setPageIndex(p => Math.max(0, p - 1))}
          >
            <ChevronLeftIcon aria-hidden="true" className="size-3" />
            <span>{t('上一周', 'Prev wk')}</span>
          </Button>
          <span className="px-1 font-mono text-[11px] tabular-nums text-foreground" data-testid="three-test-week-label">
            {t(`第 ${effectivePage + 1} / ${totalPages} 周（${weekRangeLabel}）`, `Wk ${effectivePage + 1}/${totalPages} (${weekRangeLabel})`)}
          </span>
          <Button
            className="h-6 gap-0.5 px-2 text-[11px]"
            data-testid="three-test-next-week"
            disabled={effectivePage >= totalPages - 1}
            size="xs"
            type="button"
            variant="outline"
            onClick={() => setPageIndex(p => Math.min(totalPages - 1, p + 1))}
          >
            <span>{t('下一周', 'Next wk')}</span>
            <ChevronRightIcon aria-hidden="true" className="size-3" />
          </Button>
          <Button size="xs" type="button" variant="outline" onClick={handlePrintSheet}>
            <PrinterIcon aria-hidden="true" className="size-3.5" />
            <span>{t('打印三测单', 'Print sheet')}</span>
          </Button>
        </div>
      </div>

      <div className="cm-three-test-chart-box relative h-[180px] w-full rounded-lg border border-border bg-card p-2">
        <canvas ref={sheetCanvasRef} className="cm-three-test-live-canvas" />
        <svg
          aria-label={t('住院体温脉搏曲线打印图', 'Printable temperature & pulse chart')}
          className="cm-three-test-print-svg"
          preserveAspectRatio="xMidYMid meet"
          role="img"
          viewBox={`0 0 ${printSvg.W} ${printSvg.H}`}
        >
          {/* Legend */}
          <g>
            <line className="cm-tt-line-temp" x1="360" x2="384" y1="11" y2="11" />
            <circle className="cm-tt-dot-temp" cx="372" cy="11" r="3.2" />
            <text className="cm-tt-label-temp" x="390" y="14.5">{t('体温 (°C)', 'Temp (°C)')}</text>
            <line className="cm-tt-line-pulse" x1="472" x2="496" y1="11" y2="11" />
            <circle className="cm-tt-dot-pulse" cx="484" cy="11" r="3.2" />
            <text className="cm-tt-label-pulse" x="502" y="14.5">{t('脉搏 (bpm)', 'Pulse (bpm)')}</text>
            <line className="cm-tt-guide-37" x1="590" x2="614" y1="11" y2="11" />
            <text className="cm-tt-label-guide" x="620" y="14.5">{t('37.0°C 基准线', '37.0°C line')}</text>
          </g>

          {/* Horizontal gridlines & Left Temp axis (35–40°C) */}
          {[35, 36, 37, 38, 39, 40].map((tempVal) => {
            const y = printSvg.yForTemp(tempVal)
            return (
              <g key={`t-${tempVal}`}>
                <line className="cm-tt-grid-h" x1={printSvg.left} x2={printSvg.right} y1={y} y2={y} />
                <text className="cm-tt-label-temp" textAnchor="end" x={printSvg.left - 8} y={y + 3.5}>
                  {tempVal}
                </text>
              </g>
            )
          })}
          <text className="cm-tt-label-temp" textAnchor="middle" transform={`rotate(-90 16 ${(printSvg.top + printSvg.bottom) / 2})`} x="16" y={(printSvg.top + printSvg.bottom) / 2}>
            T (°C)
          </text>

          {/* Right Pulse axis (40–160 bpm) */}
          {[40, 60, 80, 100, 120, 140, 160].map((pulseVal) => {
            const y = printSvg.yForPulse(pulseVal)
            return (
              <text key={`p-${pulseVal}`} className="cm-tt-label-pulse" textAnchor="start" x={printSvg.right + 8} y={y + 3.5}>
                {pulseVal}
              </text>
            )
          })}
          <text className="cm-tt-label-pulse" textAnchor="middle" transform={`rotate(90 1026 ${(printSvg.top + printSvg.bottom) / 2})`} x="1026" y={(printSvg.top + printSvg.bottom) / 2}>
            P (bpm)
          </text>

          {/* Vertical slot lines & day boundaries + X-axis day labels */}
          {slotColumns.map((col, idx) => {
            const x = printSvg.left + (idx / Math.max(1, slotColumns.length)) * printSvg.plotW
            return (
              <line
                key={`v-${col.key}`}
                className={idx % 6 === 0 && idx > 0 ? 'cm-tt-day-line' : 'cm-tt-grid-v'}
                x1={x}
                x2={x}
                y1={printSvg.top}
                y2={printSvg.bottom}
              />
            )
          })}
          {days.map((day, dIdx) => {
            const cx = printSvg.left + ((dIdx + 0.5) / Math.max(1, days.length)) * printSvg.plotW
            return (
              <text key={`d-${day}`} className="cm-tt-label-muted" textAnchor="middle" x={cx} y={printSvg.bottom + 16}>
                {day}
              </text>
            )
          })}

          {/* Plot border & 37.0°C dashed guide */}
          <rect className="cm-tt-frame" height={printSvg.plotH} width={printSvg.plotW} x={printSvg.left} y={printSvg.top} />
          <line className="cm-tt-guide-37" x1={printSvg.left} x2={printSvg.right} y1={printSvg.y37} y2={printSvg.y37} />

          {/* Pulse curve & points */}
          {printSvg.pulsePath ? <path className="cm-tt-line-pulse" d={printSvg.pulsePath} /> : null}
          {printSvg.pulsePts.map(pt => (
            <circle key={`pp-${pt.idx}`} className="cm-tt-dot-pulse" cx={pt.x} cy={pt.y} r="3.8" />
          ))}

          {/* Temp curve & points */}
          {printSvg.tempPath ? <path className="cm-tt-line-temp" d={printSvg.tempPath} /> : null}
          {printSvg.tempPts.map(pt => (
            <circle key={`tp-${pt.idx}`} className="cm-tt-dot-temp" cx={pt.x} cy={pt.y} r="3.8" />
          ))}
        </svg>
      </div>

      <div className="cm-three-test-table-wrap overflow-x-auto rounded-lg border border-border">
        <Table className="text-xs">
          <TableHeader>
            <TableRow>
              <TableHead className="sticky left-0 z-10 w-24 whitespace-nowrap bg-card">{t('项目 / 时点', 'Metric / Slot')}</TableHead>
              {days.map(day => (
                <TableHead key={day} className="border-l text-center font-semibold tabular-nums" colSpan={6} data-day-boundary="true">
                  {day}
                </TableHead>
              ))}
            </TableRow>
            <TableRow>
              <TableHead className="sticky left-0 z-10 bg-card text-[11px] text-muted-foreground">{t('时间', 'Hour')}</TableHead>
              {slotColumns.map((col, idx) => (
                <TableHead
                  key={col.key}
                  className={cn('px-1.5 text-center font-mono text-[10px]', idx % 6 === 0 && 'border-l')}
                  data-day-boundary={idx % 6 === 0 ? 'true' : undefined}
                >
                  {col.hour}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell className="sticky left-0 z-10 bg-card font-medium">{t('体温 (°C)', 'Temp')}</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell
                  key={col.key}
                  className={cn('px-1.5 text-center tabular-nums', idx % 6 === 0 && 'border-l')}
                  data-day-boundary={idx % 6 === 0 ? 'true' : undefined}
                >
                  {col.reading ? col.reading.temperatureC.toFixed(1) : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="sticky left-0 z-10 bg-card font-medium">{t('脉搏 (bpm)', 'Pulse')}</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell
                  key={col.key}
                  className={cn(
                    'px-1.5 text-center tabular-nums',
                    idx % 6 === 0 && 'border-l',
                    col.reading && (col.reading.pulseBpm < 55 || col.reading.pulseBpm >= 110) && 'font-semibold text-warning',
                  )}
                  data-day-boundary={idx % 6 === 0 ? 'true' : undefined}
                >
                  {col.reading ? col.reading.pulseBpm : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="sticky left-0 z-10 bg-card font-medium">{t('呼吸 (/min)', 'Resp')}</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell
                  key={col.key}
                  className={cn('px-1.5 text-center tabular-nums', idx % 6 === 0 && 'border-l')}
                  data-day-boundary={idx % 6 === 0 ? 'true' : undefined}
                >
                  {col.reading ? col.reading.respirationBpm : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="sticky left-0 z-10 bg-card font-medium">{t('血压 (上/下午)', 'BP (AM/PM)')}</TableCell>
              {bpHalfDayCells.map(cell => (
                <TableCell
                  key={cell.key}
                  className={cn('px-1 text-center text-[10px] tabular-nums', cell.isDayStart && 'border-l')}
                  colSpan={3}
                  data-day-boundary={cell.isDayStart ? 'true' : undefined}
                >
                  {cell.reading ? `${cell.reading.bloodPressure.systolicMmHg}/${cell.reading.bloodPressure.diastolicMmHg}` : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="sticky left-0 z-10 bg-card font-medium">SpO₂ (%)</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell
                  key={col.key}
                  className={cn(
                    'px-1.5 text-center tabular-nums',
                    idx % 6 === 0 && 'border-l',
                    col.reading && col.reading.oxygenSaturationPct < 94 && 'font-semibold text-destructive',
                  )}
                  data-day-boundary={idx % 6 === 0 ? 'true' : undefined}
                >
                  {col.reading ? `${col.reading.oxygenSaturationPct}%` : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="sticky left-0 z-10 bg-card font-medium">
                {fluidBoundaryLabel ? `${t('24h 入/出/尿', '24h I/O')} (${fluidBoundaryLabel})` : t('24h 入/出/尿', '24h I/O')}
              </TableCell>
              {days.map((day) => {
                const bal = fluidByDay.get(day)
                return (
                  <TableCell
                    key={day}
                    className="border-l text-center text-[11px] tabular-nums"
                    colSpan={6}
                    data-day-boundary="true"
                    data-three-test-io-cell="true"
                  >
                    {bal ? (
                      <>
                        <span>{t(`入 ${bal.totalIntakeMl} / 出 ${bal.totalOutputMl} / 尿 ${bal.urineMl}`, `In ${bal.totalIntakeMl} / Out ${bal.totalOutputMl} / U ${bal.urineMl}`)}</span>{' '}
                        <span className="inline-block whitespace-nowrap">
                          {t(`（净 ${bal.netBalanceMl >= 0 ? '+' : ''}${bal.netBalanceMl}）`, `(Net ${bal.netBalanceMl >= 0 ? '+' : ''}${bal.netBalanceMl})`)}
                        </span>
                      </>
                    ) : '—'}
                  </TableCell>
                )
              })}
            </TableRow>
          </TableBody>
        </Table>
      </div>

      {/* Print-only signature footer */}
      <footer className="cm-three-test-print-only cm-three-test-print-footer">
        <span>{t('责任护士签名：____________________', 'Nurse signature: ____________________')}</span>
        <span>{t('管床医生签名：____________________', 'Doctor signature: ____________________')}</span>
        <span>
          {t('制表时间：', 'Printed: ')}
          {printMeta?.printedAt ? formatShanghaiMinute(printMeta.printedAt) : (days.at(-1) ?? '—')}
        </span>
      </footer>
    </div>
  )
}

/** Chart.js 24h Fluid Intake / Output Stacked Bar + Net Balance Line (untruncated across active window). */
export function InpatientFluidIoChart({
  balances,
  embedded = false,
  locale,
}: {
  balances: readonly InpatientDailyFluidBalance[]
  embedded?: boolean | undefined
  locale: WorkspaceLocale
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useChartCanvas(
    canvasRef,
    () => {
      if (balances.length === 0) return null
      return {
        data: {
          datasets: [
            {
              backgroundColor: palette.info,
              borderRadius: 3,
              data: balances.map(b => b.ivInfusionMl),
              label: t('静脉输液', 'IV'),
              stack: 'intake',
              type: 'bar',
            },
            {
              backgroundColor: palette.infoSoft,
              borderColor: palette.info,
              borderRadius: 3,
              borderWidth: 1,
              data: balances.map(b => Math.max(0, b.totalIntakeMl - b.ivInfusionMl)),
              label: t('经口/其他入量', 'Oral/other'),
              stack: 'intake',
              type: 'bar',
            },
            {
              backgroundColor: palette.successSoft,
              borderColor: palette.success,
              borderRadius: 3,
              borderWidth: 1,
              data: balances.map(b => b.urineMl),
              label: t('尿量', 'Urine'),
              stack: 'output',
              type: 'bar',
            },
            {
              backgroundColor: palette.warningSoft,
              borderColor: palette.warning,
              borderRadius: 3,
              borderWidth: 1,
              data: balances.map(b => Math.max(0, b.totalOutputMl - b.urineMl)),
              label: t('引流/其他出量', 'Drain/other'),
              stack: 'output',
              type: 'bar',
            },
            {
              borderColor: palette.destructive,
              borderWidth: 2,
              data: balances.map(b => b.netBalanceMl),
              label: t('净平衡 (mL)', 'Net (mL)'),
              pointRadius: 4,
              tension: 0.2,
              type: 'line',
            },
          ],
          labels: balances.map(b => formatShortShanghaiDay(b.businessDay)),
        },
        options: {
          animation: false,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              display: true,
              labels: { boxWidth: 10, color: palette.mutedForeground, font: { size: 10 } },
              position: 'bottom',
            },
          },
          responsive: true,
          scales: {
            x: {
              grid: { display: false },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0, maxTicksLimit: 10 },
            },
            y: { grid: { color: palette.grid }, ticks: { color: palette.mutedForeground, font: { size: 10 } } },
          },
        },
        type: 'bar',
      }
    },
    [balances, palette, zh],
  )

  if (balances.length === 0) return null

  return (
    <div className={cn('relative w-full', embedded ? 'h-[160px]' : 'h-[165px] rounded-md border border-border/80 bg-card p-2')}>
      <canvas ref={canvasRef} />
    </div>
  )
}

/** Chart.js POCT Bedside Glucose Curve with 3.9–10.0 mmol/L target corridor (untruncated across active window). */
export function InpatientGlucoseChart({
  embedded = false,
  locale,
  readings,
}: {
  embedded?: boolean | undefined
  locale: WorkspaceLocale
  readings: readonly InpatientGlucoseReading[]
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const palette = useInpatientChartPalette()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useChartCanvas(
    canvasRef,
    () => {
      if (readings.length === 0) return null
      return {
        data: {
          datasets: [
            {
              borderColor: palette.primary,
              borderWidth: 2,
              data: readings.map(r => r.valueMmolL),
              label: zh ? '末梢血糖 (mmol/L)' : 'POCT Glucose (mmol/L)',
              pointBackgroundColor: readings.map(r => (
                r.flag === 'critical-high' || r.flag === 'critical-low'
                  ? palette.destructive
                  : r.flag === 'high' || r.flag === 'low'
                    ? palette.warning
                    : palette.success
              )),
              pointBorderColor: palette.card,
              pointBorderWidth: 1.5,
              pointRadius: 4.5,
              tension: 0.25,
            },
          ],
          labels: readings.map(r => `${formatShortShanghaiDay(r.businessDay)} ${glucoseSlotLabel(r.slot, locale)}`),
        },
        options: {
          animation: false,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (ctx) => {
                  const r = readings[ctx.dataIndex]
                  if (!r) return ''
                  return `${r.valueMmolL.toFixed(1)} mmol/L · ${glucoseFlagLabel(r.flag, locale)}`
                },
              },
            },
          },
          responsive: true,
          scales: {
            x: {
              grid: { display: false },
              ticks: { autoSkip: true, color: palette.mutedForeground, font: { size: 10 }, maxRotation: 20, maxTicksLimit: 10 },
            },
            y: {
              grid: { color: palette.grid },
              suggestedMax: 14,
              suggestedMin: 3,
              ticks: { color: palette.mutedForeground, font: { size: 10 } },
            },
          },
        },
        plugins: [
          createClinicalGuidesPlugin({
            bands: [{ color: palette.successSoft, max: 10.0, min: 3.9, yAxisId: 'y' }],
            lines: [
              { color: palette.warning, dash: [3, 3], label: '10.0', value: 10.0, yAxisId: 'y' },
              { color: palette.warning, dash: [3, 3], label: '3.9', value: 3.9, yAxisId: 'y' },
            ],
            textColor: palette.warning,
          }),
        ],
        type: 'line',
      }
    },
    [locale, palette, readings, zh],
  )

  if (readings.length === 0) return null

  return (
    <div className={cn('relative w-full', embedded ? 'h-[160px]' : 'h-[165px] rounded-md border border-border/80 bg-card p-2')}>
      <canvas ref={canvasRef} />
    </div>
  )
}
