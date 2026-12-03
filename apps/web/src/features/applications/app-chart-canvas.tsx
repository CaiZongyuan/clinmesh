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
import { useEffect, useRef, useState } from 'react'

ChartJs.register(
  BarController,
  BarElement,
  CategoryScale,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
)

export interface AppChartCanvasProps {
  readonly kind: 'line' | 'bar'
  readonly labels: readonly string[]
  readonly series: readonly {
    readonly label: string
    readonly values: readonly (number | null)[]
    readonly unit?: string | undefined
  }[]
  readonly yUnit?: string | undefined
  readonly referenceLines?: readonly {
    readonly value: number
    readonly label: string
    readonly tone?: 'info' | 'warning' | 'danger' | 'success' | undefined
  }[] | undefined
}

const CHART_VAR_FALLBACKS: Readonly<Record<string, string>> = {
  '--chart-1': 'oklch(0.55 0.16 196)',
  '--chart-2': 'oklch(0.6 0.14 250)',
  '--chart-3': 'oklch(0.65 0.15 155)',
  '--chart-4': 'oklch(0.68 0.15 70)',
  '--border': 'oklch(0.86 0.01 250)',
  '--muted-foreground': 'oklch(0.52 0.02 250)',
  '--info': 'oklch(0.56 0.16 240)',
  '--success': 'oklch(0.55 0.16 155)',
  '--warning': 'oklch(0.68 0.16 70)',
  '--destructive': 'oklch(0.56 0.2 25)',
}

function readCssVar(name: string): string {
  if (typeof window === 'undefined') return CHART_VAR_FALLBACKS[name] ?? 'oklch(0.55 0.16 196)'
  let current = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  let guard = 0
  while (current.startsWith('var(') && guard < 4) {
    guard += 1
    const match = current.match(/^var\(\s*(--[A-Za-z0-9_-]+)/)
    if (!match?.[1]) break
    current = window.getComputedStyle(document.documentElement).getPropertyValue(match[1]).trim()
  }
  return current.length > 0 ? current : (CHART_VAR_FALLBACKS[name] ?? 'oklch(0.55 0.16 196)')
}

export default function AppChartCanvas({
  kind,
  labels,
  series,
  yUnit,
  referenceLines,
}: AppChartCanvasProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [themeTick, setThemeTick] = useState(0)
  const [renderFailed, setRenderFailed] = useState(false)

  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setThemeTick(t => t + 1))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-theme-option-palette', 'data-motion', 'style'],
    })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const palette = [
      readCssVar('--chart-1'),
      readCssVar('--chart-2'),
      readCssVar('--chart-3'),
      readCssVar('--chart-4'),
    ]
    const borderColor = readCssVar('--border')
    const textColor = readCssVar('--muted-foreground')
    const toneColors = {
      info: readCssVar('--info'),
      success: readCssVar('--success'),
      warning: readCssVar('--warning'),
      danger: readCssVar('--destructive'),
    }

    const refLinePlugin: Plugin = {
      id: 'clinmeshAppRefLines',
      afterDatasetsDraw(chart) {
        if (!referenceLines || referenceLines.length === 0) return
        const yScale = chart.scales.y
        const area = chart.chartArea
        if (!yScale || !area) return
        const c = chart.ctx
        for (const ref of referenceLines) {
          if (!Number.isFinite(ref.value)) continue
          const yPx = yScale.getPixelForValue(ref.value)
          if (yPx < area.top || yPx > area.bottom) continue
          const stroke = toneColors[ref.tone ?? 'warning']
          c.save()
          c.strokeStyle = stroke
          c.lineWidth = 1.5
          c.setLineDash([5, 4])
          c.beginPath()
          c.moveTo(area.left, yPx)
          c.lineTo(area.right, yPx)
          c.stroke()
          c.fillStyle = stroke
          c.font = '11px Inter, system-ui, sans-serif'
          c.textAlign = 'right'
          c.fillText(ref.label, area.right - 4, Math.max(area.top + 12, yPx - 4))
          c.restore()
        }
      },
    }

    const datasets = series.map((s, idx) => {
      const color = palette[idx % palette.length]!
      return {
        label: s.unit ? `${s.label} (${s.unit})` : s.label,
        data: [...s.values],
        borderColor: color,
        backgroundColor: kind === 'bar' ? color : color,
        borderWidth: kind === 'line' ? 2 : 0,
        borderRadius: kind === 'bar' ? 4 : 0,
        tension: 0.25,
        spanGaps: false,
        pointRadius: kind === 'line' ? 3.5 : 0,
      }
    })

    const reducedMotion = document.documentElement.dataset.motion === 'reduced'
    const config: ChartConfiguration = {
      type: kind,
      data: {
        labels: [...labels],
        datasets,
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reducedMotion ? false : { duration: 220 },
        plugins: {
          legend: {
            display: series.length > 1,
            labels: { color: textColor, boxWidth: 10, font: { size: 11 } },
          },
        },
        scales: {
          x: {
            ticks: { color: textColor, font: { size: 11 } },
            grid: { display: false },
          },
          y: {
            ticks: { color: textColor, font: { size: 11 } },
            grid: { color: borderColor },
            title: yUnit
              ? { display: true, text: yUnit, color: textColor, font: { size: 11 } }
              : { display: false },
          },
        },
      },
      plugins: [refLinePlugin],
    }

    let instance: ChartJs | null = null
    try {
      setRenderFailed(false)
      instance = new ChartJs(ctx, config)
    } catch {
      setRenderFailed(true)
    }
    return () => {
      instance?.destroy()
    }
  }, [kind, labels, referenceLines, series, themeTick, yUnit])

  if (renderFailed) {
    return (
      <div className="rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground">
        图表画布初始化失败，请切换至表格视图查看原始数值。
      </div>
    )
  }

  return (
    <div className="h-60 w-full">
      <canvas ref={canvasRef} />
    </div>
  )
}
