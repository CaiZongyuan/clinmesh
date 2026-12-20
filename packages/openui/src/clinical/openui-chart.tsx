import type {
  OpenUiChartColor,
  OpenUiChartKind,
  OpenUiChartOptionsV2,
  OpenUiChartSeriesItem,
} from '@clinmesh/contracts/openui'
import { OPENUI_BUDGETS } from '@clinmesh/contracts/openui'
import { Badge } from '@clinmesh/ui/components/badge'
import {
  ArcElement,
  BarController,
  BarElement,
  CategoryScale,
  Chart as ChartJs,
  DoughnutController,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PieController,
  PointElement,
  Tooltip,
  type ChartConfiguration,
  type Plugin,
} from 'chart.js'
import { useEffect, useMemo, useRef, useState } from 'react'

let chartJsRegistered = false
function ensureChartJsRegistered(): void {
  if (chartJsRegistered) return
  chartJsRegistered = true
  ChartJs.register(
    ArcElement,
    BarController,
    BarElement,
    CategoryScale,
    DoughnutController,
    LinearScale,
    LineController,
    LineElement,
    PieController,
    PointElement,
    Tooltip,
    Legend,
    Filler,
  )
}

export interface OpenUiClinicalChartProps {
  readonly title: string
  readonly kind: OpenUiChartKind
  readonly labels: readonly string[]
  readonly series: readonly OpenUiChartSeriesItem[]
  readonly unit?: string | undefined
  readonly referenceLow?: number | undefined
  readonly referenceHigh?: number | undefined
  readonly options?: OpenUiChartOptionsV2 | undefined
  readonly isStreaming: boolean
}

const DEFAULT_TOKEN_SEQUENCE: readonly OpenUiChartColor[] = [
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'destructive',
]

const TOKEN_FALLBACKS: Readonly<Record<OpenUiChartColor, string>> = {
  'chart-1': 'oklch(0.52 0.16 255)',
  'chart-2': 'oklch(0.55 0.14 155)',
  'chart-3': 'oklch(0.56 0.12 75)',
  'chart-4': 'oklch(0.56 0.21 25)',
  'chart-5': 'oklch(0.55 0.02 250)',
  destructive: 'oklch(0.56 0.21 25)',
}

function readCssVar(name: string, fallback: string, depth = 0): string {
  if (depth > 4 || typeof window === 'undefined' || typeof document === 'undefined') return fallback
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  if (value.length === 0) return fallback
  const varMatch = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(value)
  if (varMatch && varMatch[1]) {
    return readCssVar(varMatch[1], varMatch[2]?.trim() || fallback, depth + 1)
  }
  return value
}

function resolveChartColor(token: OpenUiChartColor | undefined, index: number): string {
  const validToken: OpenUiChartColor =
    token !== undefined && token in TOKEN_FALLBACKS
      ? token
      : (DEFAULT_TOKEN_SEQUENCE[index % DEFAULT_TOKEN_SEQUENCE.length] ?? 'chart-1')
  return readCssVar(`--${validToken}`, TOKEN_FALLBACKS[validToken])
}

function isReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced') {
    return true
  }
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

interface ReferenceLinesOptions {
  low?: number | undefined
  high?: number | undefined
  unit?: string | undefined
  strokeColor: string
  bandColor: string
  textColor: string
  showReferenceBand?: boolean | undefined
  referenceBandLabel?: string | undefined
}

function createReferenceLinesPlugin(opts: ReferenceLinesOptions): Plugin<'line' | 'bar'> {
  return {
    id: 'clinmeshReferenceLines',
    beforeDatasetsDraw(chart) {
      if (!opts.showReferenceBand) return
      if (typeof opts.low !== 'number' || !Number.isFinite(opts.low)) return
      if (typeof opts.high !== 'number' || !Number.isFinite(opts.high)) return
      const yScale = chart.scales.y
      const area = chart.chartArea
      if (!yScale || !area) return
      const yTop = Math.max(area.top, Math.min(area.bottom, yScale.getPixelForValue(opts.high)))
      const yBottom = Math.max(area.top, Math.min(area.bottom, yScale.getPixelForValue(opts.low)))
      if (!Number.isFinite(yTop) || !Number.isFinite(yBottom) || yBottom <= yTop) return
      const ctx = chart.ctx
      ctx.save()
      ctx.globalAlpha = 0.12
      ctx.fillStyle = opts.bandColor
      ctx.fillRect(area.left, yTop, area.right - area.left, yBottom - yTop)
      ctx.globalAlpha = 1
      if (opts.referenceBandLabel) {
        ctx.fillStyle = opts.textColor
        ctx.font = '10px ui-sans-serif, system-ui, -apple-system, sans-serif'
        ctx.textAlign = 'left'
        ctx.textBaseline = 'top'
        ctx.fillText(opts.referenceBandLabel, area.left + 6, yTop + 4)
      }
      ctx.restore()
    },
    afterDatasetsDraw(chart) {
      const yScale = chart.scales.y
      const area = chart.chartArea
      if (!yScale || !area) return
      const ctx = chart.ctx
      const drawLine = (val: number, labelPrefix: string) => {
        const y = yScale.getPixelForValue(val)
        if (!Number.isFinite(y) || y < area.top - 2 || y > area.bottom + 2) return
        ctx.save()
        ctx.beginPath()
        ctx.setLineDash([5, 4])
        ctx.lineWidth = 1.25
        ctx.strokeStyle = opts.strokeColor
        ctx.moveTo(area.left, y)
        ctx.lineTo(area.right, y)
        ctx.stroke()
        ctx.setLineDash([])
        ctx.fillStyle = opts.textColor
        ctx.font = '11px ui-sans-serif, system-ui, -apple-system, sans-serif'
        ctx.textAlign = 'right'
        ctx.textBaseline = 'bottom'
        const suffix = opts.unit ? ` ${opts.unit}` : ''
        ctx.fillText(`${labelPrefix} ${val}${suffix}`, area.right - 4, Math.max(area.top + 12, y - 3))
        ctx.restore()
      }
      if (typeof opts.high === 'number' && Number.isFinite(opts.high)) {
        drawLine(opts.high, '上限')
      }
      if (typeof opts.low === 'number' && Number.isFinite(opts.low)) {
        drawLine(opts.low, '下限')
      }
    },
  }
}

export function OpenUiClinicalChart({
  title,
  kind,
  labels,
  series,
  unit,
  referenceLow,
  referenceHigh,
  options,
  isStreaming,
}: OpenUiClinicalChartProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const chartInstanceRef = useRef<ChartJs | null>(null)
  const [themeRevision, setThemeRevision] = useState(0)
  const [canvasUnavailable, setCanvasUnavailable] = useState(false)

  const safeKind: OpenUiChartKind =
    kind === 'bar' || kind === 'pie' || kind === 'doughnut' ? kind : 'line'
  const isRadial = safeKind === 'pie' || safeKind === 'doughnut'
  const safeTitle = typeof title === 'string' && title.trim().length > 0 ? title : '临床趋势图'
  const safeLabels = useMemo<string[]>(
    () => (Array.isArray(labels)
      ? labels.slice(0, OPENUI_BUDGETS.maxSeriesPoints).map(lbl => (typeof lbl === 'string' ? lbl : String(lbl ?? '')))
      : []),
    [labels],
  )
  const safeSeries = useMemo<Array<{
    readonly name: string
    readonly colorToken: OpenUiChartColor | undefined
    readonly yAxisId: 'y' | 'y1'
    readonly seriesType: 'line' | 'bar' | undefined
    readonly values: Array<number | null>
  }>>(
    () => (Array.isArray(series) ? series.slice(0, OPENUI_BUDGETS.maxSeriesCount) : [])
      .filter((item): item is OpenUiChartSeriesItem => typeof item === 'object' && item !== null)
      .map((item: OpenUiChartSeriesItem, idx) => ({
        name: typeof item.name === 'string' && item.name.trim().length > 0 ? item.name : `序列 ${idx + 1}`,
        colorToken: item.colorToken,
        yAxisId: item.yAxisId === 'y1' ? 'y1' : 'y',
        seriesType: item.seriesType === 'line' || item.seriesType === 'bar' ? item.seriesType : undefined,
        values: Array.isArray(item.values)
          ? item.values
              .slice(0, OPENUI_BUDGETS.maxSeriesPoints)
              .map((v: number | null) => (typeof v === 'number' && Number.isFinite(v) ? v : null))
          : [],
      })),
    [series],
  )

  const hasSecondaryAxis = !isRadial && safeSeries.some(s => s.yAxisId === 'y1')

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      setThemeRevision(rev => rev + 1)
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-theme-option-palette', 'data-motion', 'style'],
    })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext('2d')
    } catch {
      ctx = null
    }
    if (!ctx) {
      setCanvasUnavailable(true)
      return
    }
    setCanvasUnavailable(false)

    if (chartInstanceRef.current) {
      chartInstanceRef.current.destroy()
      chartInstanceRef.current = null
    }

    const mutedFg = readCssVar('--muted-foreground', 'oklch(0.55 0.02 250)')
    const fg = readCssVar('--foreground', 'oklch(0.24 0.02 250)')
    const border = readCssVar('--border', 'oklch(0.88 0.01 250 / 0.6)')
    const destructive = readCssVar('--destructive', 'oklch(0.56 0.21 25)')
    const warning = readCssVar('--warning', 'oklch(0.56 0.12 75)')
    const success = readCssVar('--success', 'oklch(0.55 0.14 155)')
    const cardBg = readCssVar('--card', 'oklch(0.99 0.002 250)')

    let config: ChartConfiguration

    if (isRadial) {
      const primarySeries = safeSeries[0]
      const sliceColors = safeLabels.map((_, idx) => resolveChartColor(undefined, idx))
      config = {
        type: safeKind,
        data: {
          labels: safeLabels,
          datasets: primarySeries
            ? [{
                label: primarySeries.name,
                data: primarySeries.values.map(v => (v === null ? 0 : Math.max(0, v))),
                backgroundColor: sliceColors,
                borderColor: cardBg,
                borderWidth: 2,
              }]
            : [],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: isStreaming || isReducedMotion() ? false : { duration: 220 },
          plugins: {
            legend: {
              display: true,
              position: 'right',
              labels: {
                color: fg,
                boxWidth: 10,
                boxHeight: 10,
                font: { size: 11 },
              },
            },
            tooltip: {
              callbacks: {
                label(context) {
                  const val = typeof context.parsed === 'number' ? context.parsed : null
                  if (val === null || !Number.isFinite(val)) return `${context.label}: 暂无记录`
                  const suffix = unit ? ` ${unit}` : ''
                  return `${context.label}: ${val}${suffix}`
                },
              },
            },
          },
        },
      }
    } else {
      const isAbnormalPoint = (val: number | null, yAxisId: 'y' | 'y1'): boolean => {
        if (val === null || yAxisId === 'y1') return false
        if (typeof referenceHigh === 'number' && Number.isFinite(referenceHigh) && val > referenceHigh) return true
        if (typeof referenceLow === 'number' && Number.isFinite(referenceLow) && val < referenceLow) return true
        return false
      }

      const datasets = safeSeries.map((s, idx) => {
        const color = resolveChartColor(s.colorToken, idx)
        const effectiveType = s.seriesType ?? safeKind
        if (effectiveType === 'bar') {
          return {
            type: 'bar' as const,
            label: s.name,
            yAxisID: s.yAxisId,
            data: s.values,
            backgroundColor: s.values.map(v => (isAbnormalPoint(v, s.yAxisId) ? destructive : color)),
            borderColor: s.values.map(v => (isAbnormalPoint(v, s.yAxisId) ? destructive : color)),
            borderWidth: 1,
            borderRadius: 4,
            maxBarThickness: 32,
          }
        }
        return {
          type: 'line' as const,
          label: s.name,
          yAxisID: s.yAxisId,
          data: s.values,
          borderColor: color,
          backgroundColor: color,
          borderWidth: 2,
          tension: 0.25,
          spanGaps: false,
          pointRadius: s.values.map(v => (isAbnormalPoint(v, s.yAxisId) ? 5 : 3.5)),
          pointHoverRadius: 6,
          pointBackgroundColor: s.values.map(v => (isAbnormalPoint(v, s.yAxisId) ? destructive : color)),
          pointBorderColor: s.values.map(v => (isAbnormalPoint(v, s.yAxisId) ? destructive : color)),
        }
      })

      const numericVals: number[] = []
      for (const s of safeSeries) {
        if (s.yAxisId !== 'y') continue
        for (const v of s.values) {
          if (v !== null) numericVals.push(v)
        }
      }
      if (typeof referenceLow === 'number' && Number.isFinite(referenceLow)) numericVals.push(referenceLow)
      if (typeof referenceHigh === 'number' && Number.isFinite(referenceHigh)) numericVals.push(referenceHigh)

      const suggestedMin = numericVals.length > 0 ? Math.min(...numericVals) : undefined
      const suggestedMax = numericVals.length > 0 ? Math.max(...numericVals) : undefined
      const pad = suggestedMin !== undefined && suggestedMax !== undefined
        ? Math.max(1, (suggestedMax - suggestedMin) * 0.12)
        : undefined
      const stacked = Boolean(options?.stacked)

      config = {
        type: safeKind,
        data: {
          labels: safeLabels,
          datasets,
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: isStreaming || isReducedMotion() ? false : { duration: 220 },
          interaction: {
            mode: 'index',
            intersect: false,
          },
          plugins: {
            legend: {
              display: safeSeries.length > 1,
              position: 'top',
              labels: {
                color: fg,
                boxWidth: 10,
                boxHeight: 10,
                font: { size: 11 },
              },
            },
            tooltip: {
              callbacks: {
                label(context) {
                  const raw = context.parsed.y
                  if (raw === null || raw === undefined || !Number.isFinite(raw)) {
                    return `${context.dataset.label ?? ''}: 暂无记录`
                  }
                  const dsAxis = (context.dataset as { yAxisID?: string }).yAxisID === 'y1' ? 'y1' : 'y'
                  const axisUnit = dsAxis === 'y1' ? options?.secondaryUnit : unit
                  const suffix = axisUnit ? ` ${axisUnit}` : ''
                  const flag = isAbnormalPoint(raw, dsAxis) ? ' (超参考区间)' : ''
                  return `${context.dataset.label ?? ''}: ${raw}${suffix}${flag}`
                },
              },
            },
          },
          scales: {
            x: {
              stacked,
              ticks: {
                color: mutedFg,
                font: { size: 11 },
                maxRotation: 0,
                autoSkip: true,
              },
              grid: {
                display: false,
              },
            },
            y: {
              position: 'left',
              stacked,
              ...(suggestedMin !== undefined && pad !== undefined ? { suggestedMin: Math.floor(suggestedMin - pad) } : {}),
              ...(suggestedMax !== undefined && pad !== undefined ? { suggestedMax: Math.ceil(suggestedMax + pad) } : {}),
              ticks: {
                color: mutedFg,
                font: { size: 11 },
              },
              grid: {
                color: border,
              },
            },
            ...(hasSecondaryAxis
              ? {
                  y1: {
                    position: 'right' as const,
                    ticks: {
                      color: mutedFg,
                      font: { size: 11 },
                    },
                    grid: {
                      drawOnChartArea: false,
                    },
                  },
                }
              : {}),
          },
        },
        plugins: [
          createReferenceLinesPlugin({
            low: referenceLow,
            high: referenceHigh,
            unit,
            strokeColor: warning,
            bandColor: success,
            textColor: mutedFg,
            showReferenceBand: options?.showReferenceBand,
            referenceBandLabel: options?.referenceBandLabel,
          }),
        ],
      }
    }

    try {
      ensureChartJsRegistered()
      chartInstanceRef.current = new ChartJs(ctx, config)
    } catch {
      chartInstanceRef.current = null
      setCanvasUnavailable(true)
    }

    return () => {
      if (chartInstanceRef.current) {
        chartInstanceRef.current.destroy()
        chartInstanceRef.current = null
      }
    }
  }, [hasSecondaryAxis, isRadial, isStreaming, options, referenceHigh, referenceLow, safeKind, safeLabels, safeSeries, themeRevision, unit])

  const hasRefRange = !isRadial && (
    (typeof referenceLow === 'number' && Number.isFinite(referenceLow))
    || (typeof referenceHigh === 'number' && Number.isFinite(referenceHigh))
  )
  const refText = useMemo(() => {
    if (!hasRefRange) return null
    const suffix = unit ? ` ${unit}` : ''
    if (referenceLow !== undefined && referenceHigh !== undefined) {
      return `参考区间 ${referenceLow}–${referenceHigh}${suffix}`
    }
    if (referenceHigh !== undefined) {
      return `参考上限 ≤ ${referenceHigh}${suffix}`
    }
    return `参考下限 ≥ ${referenceLow}${suffix}`
  }, [hasRefRange, referenceHigh, referenceLow, unit])

  return (
    <div className="rounded-lg border border-border bg-card/60 p-3" data-cm-openui-chart={safeKind}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 text-xs font-semibold text-foreground">{safeTitle}</div>
        <div className="flex flex-wrap items-center gap-1.5">
          {unit ? (
            <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">
              {unit}
            </Badge>
          ) : null}
          {hasSecondaryAxis && options?.secondaryUnit ? (
            <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="secondary">
              右轴 {options.secondaryUnit}
            </Badge>
          ) : null}
          {refText ? (
            <span className="text-[11px] text-muted-foreground tabular-nums">{refText}</span>
          ) : null}
        </div>
      </div>

      {canvasUnavailable ? (
        <div className="space-y-1.5 rounded-md border border-dashed border-border bg-muted/20 p-2.5 text-xs" data-cm-openui-chart-fallback="true">
          <div className="font-mono text-[11px] text-muted-foreground">
            {safeLabels.join(' · ')}
          </div>
          {safeSeries.map((s, idx) => (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs" key={`${s.name}-${idx}`}>
              <span className="font-medium text-foreground">{s.name}</span>
              <span className="font-mono text-muted-foreground tabular-nums">
                {s.values.map(v => (v === null ? '暂无记录' : `${v}${unit ? ` ${unit}` : ''}`)).join(', ')}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="relative h-56 w-full min-w-0">
          <canvas aria-label={safeTitle} ref={canvasRef} role="img" />
        </div>
      )}
    </div>
  )
}
