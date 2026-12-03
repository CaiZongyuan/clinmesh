import type { OpenUiChartColor, OpenUiChartSeriesItem } from '@clinmesh/contracts/openui'
import { OPENUI_BUDGETS } from '@clinmesh/contracts/openui'
import { Badge } from '@clinmesh/ui/components/badge'
import {
  BarController,
  BarElement,
  CategoryScale,
  Chart as ChartJs,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
  type ChartConfiguration,
  type Plugin,
} from 'chart.js'
import { useEffect, useMemo, useRef, useState } from 'react'

ChartJs.register(
  BarController,
  BarElement,
  CategoryScale,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
  Legend,
  Filler,
)

export interface OpenUiClinicalChartProps {
  readonly title: string
  readonly kind: 'line' | 'bar'
  readonly labels: readonly string[]
  readonly series: readonly OpenUiChartSeriesItem[]
  readonly unit?: string | undefined
  readonly referenceLow?: number | undefined
  readonly referenceHigh?: number | undefined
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
  textColor: string
}

function createReferenceLinesPlugin(opts: ReferenceLinesOptions): Plugin<'line' | 'bar'> {
  return {
    id: 'clinmeshReferenceLines',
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
  isStreaming,
}: OpenUiClinicalChartProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const chartInstanceRef = useRef<ChartJs | null>(null)
  const [themeRevision, setThemeRevision] = useState(0)
  const [canvasUnavailable, setCanvasUnavailable] = useState(false)

  const safeKind: 'line' | 'bar' = kind === 'bar' ? 'bar' : 'line'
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
    readonly values: Array<number | null>
  }>>(
    () => (Array.isArray(series) ? series.slice(0, OPENUI_BUDGETS.maxSeriesCount) : [])
      .filter((item): item is OpenUiChartSeriesItem => typeof item === 'object' && item !== null)
      .map((item: OpenUiChartSeriesItem, idx) => ({
        name: typeof item.name === 'string' && item.name.trim().length > 0 ? item.name : `序列 ${idx + 1}`,
        colorToken: item.colorToken,
        values: Array.isArray(item.values)
          ? item.values
              .slice(0, OPENUI_BUDGETS.maxSeriesPoints)
              .map((v: number | null) => (typeof v === 'number' && Number.isFinite(v) ? v : null))
          : [],
      })),
    [series],
  )

  // Track light/dark theme, palette option, and motion toggles on documentElement to re-resolve CSS semantic tokens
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

    const isAbnormalPoint = (val: number | null): boolean => {
      if (val === null) return false
      if (typeof referenceHigh === 'number' && Number.isFinite(referenceHigh) && val > referenceHigh) return true
      if (typeof referenceLow === 'number' && Number.isFinite(referenceLow) && val < referenceLow) return true
      return false
    }

    const datasets = safeSeries.map((s, idx) => {
      const color = resolveChartColor(s.colorToken, idx)
      if (safeKind === 'bar') {
        return {
          label: s.name,
          data: s.values,
          backgroundColor: s.values.map(v => (isAbnormalPoint(v) ? destructive : color)),
          borderColor: s.values.map(v => (isAbnormalPoint(v) ? destructive : color)),
          borderWidth: 1,
          borderRadius: 4,
          maxBarThickness: 32,
        }
      }
      return {
        label: s.name,
        data: s.values,
        borderColor: color,
        backgroundColor: color,
        borderWidth: 2,
        tension: 0.25,
        spanGaps: false,
        pointRadius: s.values.map(v => (isAbnormalPoint(v) ? 5 : 3.5)),
        pointHoverRadius: 6,
        pointBackgroundColor: s.values.map(v => (isAbnormalPoint(v) ? destructive : color)),
        pointBorderColor: s.values.map(v => (isAbnormalPoint(v) ? destructive : color)),
      }
    })

    const numericVals: number[] = []
    for (const s of safeSeries) {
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

    const config: ChartConfiguration<'line' | 'bar'> = {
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
                const suffix = unit ? ` ${unit}` : ''
                const flag = isAbnormalPoint(raw) ? ' (超参考区间)' : ''
                return `${context.dataset.label ?? ''}: ${raw}${suffix}${flag}`
              },
            },
          },
        },
        scales: {
          x: {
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
        },
      },
      plugins: [
        createReferenceLinesPlugin({
          low: referenceLow,
          high: referenceHigh,
          unit,
          strokeColor: warning,
          textColor: mutedFg,
        }),
      ],
    }

    try {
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
  }, [isStreaming, referenceHigh, referenceLow, safeKind, safeLabels, safeSeries, themeRevision, unit])

  const hasRefRange = (typeof referenceLow === 'number' && Number.isFinite(referenceLow))
    || (typeof referenceHigh === 'number' && Number.isFinite(referenceHigh))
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
