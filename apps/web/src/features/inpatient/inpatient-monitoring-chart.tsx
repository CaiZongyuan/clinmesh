import type {
  InpatientDailyFluidBalance,
  InpatientGlucoseReading,
  InpatientMonitoringEventMarker,
  InpatientVitalSignsHistoryItem,
} from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { Chart, registerables, type ChartConfiguration, type Plugin } from 'chart.js'
import { ChevronDownIcon, ChevronUpIcon, PrinterIcon, SparklesIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { useInpatientChartPalette, type InpatientChartPalette } from './inpatient-chart-theme.ts'
import {
  consciousnessLabel,
  formatShortShanghaiDay,
  glucoseFlagLabel,
  glucoseSlotLabel,
  mewsBadgeClass,
  mewsRiskLabel,
  oxygenSupportLabel,
  shiftLabel,
} from './inpatient-monitoring-labels.ts'

Chart.register(...registerables)

export interface InpatientMarSwimlaneItem {
  readonly doseText: string
  readonly id: string
  readonly label: string
  readonly occurredAt: string
  readonly routeText?: string | undefined
  readonly status: 'completed' | 'dispensed' | 'pending' | 'cancelled'
}

interface ChartProps {
  events: readonly InpatientMonitoringEventMarker[]
  locale: WorkspaceLocale
  marExecutions?: readonly InpatientMarSwimlaneItem[] | undefined
  onAskAi?: ((prompt: string) => void) | undefined
  vitals: readonly InpatientVitalSignsHistoryItem[]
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
        const yTop = scale.getPixelForValue(band.max)
        const yBottom = scale.getPixelForValue(band.min)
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

interface PositionedSwimItem<T> {
  readonly item: T
  readonly lane: number
  readonly pct: number
}

function assignStaggeredLanes<T extends { occurredAt: string }>(
  items: readonly T[],
  minTs: number,
  maxTs: number,
  minGapPct = 22,
): { readonly items: readonly PositionedSwimItem<T>[]; readonly laneCount: number } {
  if (items.length === 0) return { items: [], laneCount: 1 }
  const span = Math.max(60_000, maxTs - minTs)
  const sorted = [...items]
    .map(item => ({
      item,
      pct: clamp(((Date.parse(item.occurredAt) - minTs) / span) * 86 + 7, 7, 93),
    }))
    .sort((a, b) => a.pct - b.pct)

  const laneLastPct: number[] = []
  const positioned: PositionedSwimItem<T>[] = []

  for (const entry of sorted) {
    let assignedLane = laneLastPct.findIndex(lastPct => entry.pct - lastPct >= minGapPct)
    if (assignedLane === -1) {
      assignedLane = laneLastPct.length
      laneLastPct.push(entry.pct)
    } else {
      laneLastPct[assignedLane] = entry.pct
    }
    positioned.push({ item: entry.item, lane: assignedLane, pct: entry.pct })
  }

  return { items: positioned, laneCount: Math.max(1, laneLastPct.length) }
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

export function InpatientMonitoringChart({
  events,
  locale,
  marExecutions = [],
  onAskAi,
  vitals,
}: ChartProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null)
  const [breakdownOpen, setBreakdownOpen] = useState(true)

  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const spo2CanvasRef = useRef<HTMLCanvasElement | null>(null)
  const mewsCanvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const latest = vitals.at(-1)?.revision ?? null
    setSelectedRevision(current => (vitals.some(v => v.revision === current) ? current : latest))
  }, [vitals])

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
              barThickness: 14,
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
              pointBackgroundColor: vitals.map((v, idx) => (idx === selectedIndex ? palette.card : palette.destructive)),
              pointBorderColor: palette.destructive,
              pointBorderWidth: vitals.map((_, idx) => (idx === selectedIndex ? 2.5 : 1.5)),
              pointRadius: vitals.map((_, idx) => (idx === selectedIndex ? 6 : 4)),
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
              pointRadius: vitals.map((_, idx) => (idx === selectedIndex ? 6 : 4)),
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
              ticks: { color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0 },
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
      if (vitals.length === 0) return null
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
              ticks: { color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0 },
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
    [labels, palette, vitals, zh],
  )

  // Track 3: MEWS Stepped Trend
  useChartCanvas(
    mewsCanvasRef,
    () => {
      if (vitals.length === 0) return null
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
              ticks: { color: palette.mutedForeground, font: { size: 10 }, maxRotation: 0 },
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
    [labels, palette, selectedIndex, vitals],
  )

  const timelineBounds = useMemo(() => {
    const tsList = [
      ...vitals.map(v => Date.parse(v.recordedAt)),
      ...events.map(e => Date.parse(e.occurredAt)),
      ...marExecutions.map(m => Date.parse(m.occurredAt)),
    ].filter(ts => !Number.isNaN(ts))
    if (tsList.length === 0) return { maxTs: Date.now(), minTs: Date.now() - 3_600_000 }
    return { maxTs: Math.max(...tsList), minTs: Math.min(...tsList) }
  }, [events, marExecutions, vitals])

  const eventLanes = useMemo(
    () => assignStaggeredLanes(events, timelineBounds.minTs, timelineBounds.maxTs, 24),
    [events, timelineBounds.maxTs, timelineBounds.minTs],
  )

  const marLanes = useMemo(
    () => assignStaggeredLanes(marExecutions, timelineBounds.minTs, timelineBounds.maxTs, 22),
    [marExecutions, timelineBounds.maxTs, timelineBounds.minTs],
  )

  if (vitals.length === 0 || activePoint === null) {
    return (
      <div className="rounded-lg border border-dashed bg-muted/20 px-4 py-8 text-center text-sm text-muted-foreground">
        {t('当前时段尚无生命体征记录，可点击上方「录体征」登记本次班次测量值。', 'No vital sign readings in this range yet.')}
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

  return (
    <div className="space-y-3">
      {/* Track 1: Main Temp + HR + BP Dual-Axis Chart */}
      <div className="rounded-lg border border-border bg-card p-3">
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
          <div className="flex items-center gap-2">
            <span className="tabular-nums">{t(`共 ${vitals.length} 次测量`, `${vitals.length} readings`)}</span>
            {onAskAi ? (
              <Button
                className="h-5 gap-1 rounded-full border-info/40 bg-info/10 px-2 text-[11px] text-info hover:bg-info/20"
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
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="rounded-lg border border-border bg-card p-3">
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

        <div className="rounded-lg border border-border bg-card p-3">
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
      </div>

      {/* Track 4: Non-Overlapping 2-Lane Staggered Swimlane (Clinical Events + MAR Executions) */}
      {(events.length > 0 || marExecutions.length > 0) ? (
        <div className="rounded-lg border border-border bg-muted/20 p-2.5 text-xs" data-testid="inpatient-monitoring-swimlane">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              {t('轨道 4 · 围术期临床事件与 MAR 给药执行时间轴（防重叠错层）', 'Track 4 · Clinical events & MAR swimlane')}
            </span>
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {formatShanghaiMinute(new Date(timelineBounds.minTs).toISOString()).slice(5)} → {formatShanghaiMinute(new Date(timelineBounds.maxTs).toISOString()).slice(5)}
            </span>
          </div>

          <div className="space-y-2">
            {events.length > 0 ? (
              <div className="grid grid-cols-[64px_1fr] items-stretch gap-2">
                <div className="flex items-center text-[11px] font-medium text-muted-foreground">
                  {t('临床事件', 'Events')}
                </div>
                <div
                  className="relative overflow-hidden rounded-md border border-border/80 bg-card"
                  style={{ height: `${eventLanes.laneCount * 28 + 8}px` }}
                >
                  {eventLanes.items.map(({ item, lane, pct }) => (
                    <span
                      key={item.id}
                      className={cn(
                        'absolute inline-flex h-5 max-w-[210px] -translate-x-1/2 items-center gap-1 truncate rounded-sm border px-1.5 text-[10px] font-semibold',
                        item.kind === 'admitted'
                          ? 'border-border bg-muted text-foreground'
                          : 'border-warning/50 bg-warning/15 text-warning',
                      )}
                      style={{ left: `${pct.toFixed(1)}%`, top: `${4 + lane * 28}px` }}
                      title={`${formatShanghaiMinute(item.occurredAt).slice(5)} · ${zh ? item.labelZh : item.labelEn}`}
                    >
                      <span>{item.kind === 'admitted' ? '●' : '★'}</span>
                      <span className="truncate">{zh ? item.labelZh : item.labelEn}</span>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            {marExecutions.length > 0 ? (
              <div className="grid grid-cols-[64px_1fr] items-stretch gap-2">
                <div className="flex items-center text-[11px] font-medium text-muted-foreground">
                  {t('MAR 给药', 'MAR meds')}
                </div>
                <div
                  className="relative overflow-hidden rounded-md border border-border/80 bg-card"
                  style={{ height: `${marLanes.laneCount * 28 + 8}px` }}
                >
                  {marLanes.items.map(({ item, lane, pct }) => (
                    <span
                      key={item.id}
                      className={cn(
                        'absolute inline-flex h-5 max-w-[200px] -translate-x-1/2 items-center gap-1 truncate rounded-sm border px-1.5 text-[10px] font-medium',
                        item.status === 'completed'
                          ? 'border-success/45 bg-success/15 text-success'
                          : 'border-info/45 border-dashed bg-info/10 text-info',
                      )}
                      style={{ left: `${pct.toFixed(1)}%`, top: `${4 + lane * 28}px` }}
                      title={`${formatShanghaiMinute(item.occurredAt).slice(5)} · ${item.label} ${item.doseText}`}
                    >
                      <span>{item.status === 'completed' ? '✓' : '◷'}</span>
                      <span className="truncate">{item.label} {item.doseText}</span>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Selected Timepoint Snapshot + Expandable 5-Axis MEWS Breakdown */}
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

          <div className="flex items-center gap-1.5">
            {vitals.length > 1 ? (
              <div className="flex items-center gap-1">
                {vitals.map((v, idx) => (
                  <Button
                    key={v.revision}
                    className={cn(
                      'h-5 px-1.5 font-mono text-[10px] tabular-nums',
                      v.revision === activePoint.revision && 'border-info/60 bg-info/15 text-info',
                    )}
                    size="xs"
                    type="button"
                    variant="outline"
                    onClick={() => setSelectedRevision(v.revision)}
                  >
                    #{idx + 1}
                  </Button>
                ))}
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

/** Standard Chinese 6-slot (02/06/10/14/18/22) Three-Test Sheet with Chart.js T/P graph + printable matrix. */
export function InpatientThreeTestSheet({
  businessDays,
  dailyFluidBalances,
  locale,
  vitals,
}: {
  businessDays: readonly string[]
  dailyFluidBalances: readonly InpatientDailyFluidBalance[]
  locale: WorkspaceLocale
  vitals: readonly InpatientVitalSignsHistoryItem[]
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const sheetCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const slots = ['02', '06', '10', '14', '18', '22'] as const

  const days = useMemo(
    () => (businessDays.length > 0 ? businessDays.slice(-4) : []),
    [businessDays],
  )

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
              pointRadius: 4,
              spanGaps: true,
              yAxisID: 'yT',
            },
            {
              borderColor: palette.destructive,
              borderWidth: 2,
              data: slotColumns.map(c => c.reading?.pulseBpm ?? null),
              label: t('脉搏 (bpm)', 'Pulse (bpm)'),
              pointRadius: 4,
              spanGaps: true,
              yAxisID: 'yP',
            },
          ],
          labels: slotColumns.map(c => c.hour),
        },
        options: {
          animation: false,
          maintainAspectRatio: false,
          plugins: { legend: { display: true, labels: { color: palette.mutedForeground, font: { size: 10 } } } },
          responsive: true,
          scales: {
            x: { grid: { color: palette.grid }, ticks: { color: palette.mutedForeground, font: { size: 10 } } },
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

  return (
    <div className="space-y-3" data-testid="inpatient-three-test-sheet">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground">
          {t('标准 6 时点（02 / 06 / 10 / 14 / 18 / 22）体温脉搏曲线与日汇总三测表', 'Standard 6-slot (02–22) hospital temperature/pulse sheet')}
        </span>
        <Button size="xs" type="button" variant="outline" onClick={() => window.print()}>
          <PrinterIcon aria-hidden="true" className="size-3.5" />
          <span>{t('打印三测单', 'Print sheet')}</span>
        </Button>
      </div>

      <div className="relative h-[180px] w-full rounded-lg border border-border bg-card p-2">
        <canvas ref={sheetCanvasRef} />
      </div>

      <div className="overflow-x-auto rounded-lg border border-border">
        <Table className="text-xs">
          <TableHeader>
            <TableRow>
              <TableHead className="w-24 whitespace-nowrap">{t('项目 / 时点', 'Metric / Slot')}</TableHead>
              {days.map(day => (
                <TableHead key={day} className="border-l text-center font-semibold tabular-nums" colSpan={6}>
                  {day}
                </TableHead>
              ))}
            </TableRow>
            <TableRow>
              <TableHead className="text-[11px] text-muted-foreground">{t('时间', 'Hour')}</TableHead>
              {slotColumns.map((col, idx) => (
                <TableHead
                  key={col.key}
                  className={cn('px-1.5 text-center font-mono text-[10px]', idx % 6 === 0 && 'border-l')}
                >
                  {col.hour}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell className="font-medium">{t('体温 (°C)', 'Temp')}</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell key={col.key} className={cn('px-1.5 text-center tabular-nums', idx % 6 === 0 && 'border-l')}>
                  {col.reading ? col.reading.temperatureC.toFixed(1) : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="font-medium">{t('脉搏 (bpm)', 'Pulse')}</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell
                  key={col.key}
                  className={cn(
                    'px-1.5 text-center tabular-nums',
                    idx % 6 === 0 && 'border-l',
                    col.reading && (col.reading.pulseBpm < 55 || col.reading.pulseBpm >= 110) && 'font-semibold text-warning',
                  )}
                >
                  {col.reading ? col.reading.pulseBpm : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="font-medium">{t('呼吸 (/min)', 'Resp')}</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell key={col.key} className={cn('px-1.5 text-center tabular-nums', idx % 6 === 0 && 'border-l')}>
                  {col.reading ? col.reading.respirationBpm : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="font-medium">{t('血压 (mmHg)', 'BP')}</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell key={col.key} className={cn('px-1 text-center text-[10px] tabular-nums', idx % 6 === 0 && 'border-l')}>
                  {col.reading ? `${col.reading.bloodPressure.systolicMmHg}/${col.reading.bloodPressure.diastolicMmHg}` : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="font-medium">SpO₂ (%)</TableCell>
              {slotColumns.map((col, idx) => (
                <TableCell
                  key={col.key}
                  className={cn(
                    'px-1.5 text-center tabular-nums',
                    idx % 6 === 0 && 'border-l',
                    col.reading && col.reading.oxygenSaturationPct < 94 && 'font-semibold text-destructive',
                  )}
                >
                  {col.reading ? `${col.reading.oxygenSaturationPct}%` : '—'}
                </TableCell>
              ))}
            </TableRow>
            <TableRow>
              <TableCell className="font-medium">{t('24h 入/出/尿', '24h I/O')}</TableCell>
              {days.map((day) => {
                const bal = fluidByDay.get(day)
                return (
                  <TableCell key={day} className="border-l text-center text-[11px] tabular-nums" colSpan={6}>
                    {bal
                      ? t(
                          `入 ${bal.totalIntakeMl} / 出 ${bal.totalOutputMl} / 尿 ${bal.urineMl} mL（净 ${bal.netBalanceMl >= 0 ? '+' : ''}${bal.netBalanceMl}）`,
                          `In ${bal.totalIntakeMl} / Out ${bal.totalOutputMl} / Urine ${bal.urineMl} mL (Net ${bal.netBalanceMl >= 0 ? '+' : ''}${bal.netBalanceMl})`,
                        )
                      : '—'}
                  </TableCell>
                )
              })}
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

/** Chart.js 24h Fluid Intake / Output Stacked Bar + Net Balance Line. */
export function InpatientFluidIoChart({
  balances,
  locale,
}: {
  balances: readonly InpatientDailyFluidBalance[]
  locale: WorkspaceLocale
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const palette = useInpatientChartPalette()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const recent = useMemo(() => balances.slice(-5), [balances])

  useChartCanvas(
    canvasRef,
    () => {
      if (recent.length === 0) return null
      return {
        data: {
          datasets: [
            {
              backgroundColor: palette.info,
              borderRadius: 3,
              data: recent.map(b => b.ivInfusionMl),
              label: t('静脉输液', 'IV'),
              stack: 'intake',
              type: 'bar',
            },
            {
              backgroundColor: palette.infoSoft,
              borderColor: palette.info,
              borderRadius: 3,
              borderWidth: 1,
              data: recent.map(b => Math.max(0, b.totalIntakeMl - b.ivInfusionMl)),
              label: t('经口/其他入量', 'Oral/other'),
              stack: 'intake',
              type: 'bar',
            },
            {
              backgroundColor: palette.successSoft,
              borderColor: palette.success,
              borderRadius: 3,
              borderWidth: 1,
              data: recent.map(b => b.urineMl),
              label: t('尿量', 'Urine'),
              stack: 'output',
              type: 'bar',
            },
            {
              backgroundColor: palette.warningSoft,
              borderColor: palette.warning,
              borderRadius: 3,
              borderWidth: 1,
              data: recent.map(b => Math.max(0, b.totalOutputMl - b.urineMl)),
              label: t('引流/其他出量', 'Drain/other'),
              stack: 'output',
              type: 'bar',
            },
            {
              borderColor: palette.destructive,
              borderWidth: 2,
              data: recent.map(b => b.netBalanceMl),
              label: t('净平衡 (mL)', 'Net (mL)'),
              pointRadius: 4,
              tension: 0.2,
              type: 'line',
            },
          ],
          labels: recent.map(b => formatShortShanghaiDay(b.businessDay)),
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
            x: { grid: { display: false }, ticks: { color: palette.mutedForeground, font: { size: 10 } } },
            y: { grid: { color: palette.grid }, ticks: { color: palette.mutedForeground, font: { size: 10 } } },
          },
        },
        type: 'bar',
      }
    },
    [palette, recent, zh],
  )

  if (recent.length === 0) return null

  return (
    <div className="relative h-[165px] w-full rounded-md border border-border/80 bg-card p-2">
      <canvas ref={canvasRef} />
    </div>
  )
}

/** Chart.js POCT Bedside Glucose Curve with 3.9–10.0 mmol/L target corridor. */
export function InpatientGlucoseChart({
  locale,
  readings,
}: {
  locale: WorkspaceLocale
  readings: readonly InpatientGlucoseReading[]
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const palette = useInpatientChartPalette()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const recent = useMemo(() => readings.slice(-10), [readings])

  useChartCanvas(
    canvasRef,
    () => {
      if (recent.length === 0) return null
      return {
        data: {
          datasets: [
            {
              borderColor: palette.primary,
              borderWidth: 2,
              data: recent.map(r => r.valueMmolL),
              label: zh ? '末梢血糖 (mmol/L)' : 'POCT Glucose (mmol/L)',
              pointBackgroundColor: recent.map(r => (
                r.flag === 'critical-high' || r.flag === 'critical-low'
                  ? palette.destructive
                  : r.flag === 'high' || r.flag === 'low'
                    ? palette.warning
                    : palette.success
              )),
              pointBorderColor: palette.card,
              pointBorderWidth: 1.5,
              pointRadius: 5,
              tension: 0.25,
            },
          ],
          labels: recent.map(r => `${formatShortShanghaiDay(r.businessDay)} ${glucoseSlotLabel(r.slot, locale)}`),
        },
        options: {
          animation: false,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (ctx) => {
                  const r = recent[ctx.dataIndex]
                  if (!r) return ''
                  return `${r.valueMmolL.toFixed(1)} mmol/L · ${glucoseFlagLabel(r.flag, locale)}`
                },
              },
            },
          },
          responsive: true,
          scales: {
            x: { grid: { display: false }, ticks: { color: palette.mutedForeground, font: { size: 10 }, maxRotation: 25 } },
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
    [locale, palette, recent, zh],
  )

  if (recent.length === 0) return null

  return (
    <div className="relative h-[165px] w-full rounded-md border border-border/80 bg-card p-2">
      <canvas ref={canvasRef} />
    </div>
  )
}
