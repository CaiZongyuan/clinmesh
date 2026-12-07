import type { ResearchLocale } from './types.ts'

export interface ForestPlotRow {
  readonly label: string
  readonly sampleSize?: number | undefined
  readonly estimate: number
  readonly ciLower?: number | undefined
  readonly ciUpper?: number | undefined
  readonly unit?: string | undefined
  readonly note?: string | undefined
}

export interface ForestPlotSvgProps {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly rows: readonly ForestPlotRow[]
  readonly mode?: 'ratio' | 'rate' | undefined
  readonly referenceValue?: number | undefined
  readonly locale: ResearchLocale
}

/**
 * Publication-grade clinical SVG Forest / Subgroup Effect Plot.
 * Supports both logarithmic ratio scales (HR / OR / RR with 95% CI whiskers and reference=1.0)
 * and percentage/rate subgroup comparisons with confidence intervals.
 */
export function ForestPlotSvg({
  title,
  subtitle,
  rows,
  mode = 'rate',
  referenceValue,
  locale,
}: ForestPlotSvgProps): React.JSX.Element | null {
  if (rows.length === 0) return null
  const zh = locale === 'zh-CN'

  const allValues = rows.flatMap(r => [
    r.estimate,
    ...(r.ciLower !== undefined ? [r.ciLower] : []),
    ...(r.ciUpper !== undefined ? [r.ciUpper] : []),
  ]).filter(v => Number.isFinite(v))

  const isRatio = mode === 'ratio'
  const minVal = isRatio
    ? Math.max(0.1, Math.min(0.5, ...allValues))
    : Math.min(0, ...allValues)
  const maxVal = isRatio
    ? Math.max(2.5, ...allValues) * 1.12
    : Math.max(10, ...allValues) * 1.12

  const maxN = Math.max(1, ...rows.map(r => r.sampleSize ?? 1))
  const refVal = referenceValue ?? (isRatio ? 1 : undefined)

  const xPos = (val: number): number => {
    if (isRatio) {
      const lo = Math.log(Math.max(0.05, minVal))
      const hi = Math.log(Math.max(minVal + 0.1, maxVal))
      const clamped = Math.log(Math.max(0.05, val))
      return Math.max(2, Math.min(98, ((clamped - lo) / Math.max(0.001, hi - lo)) * 100))
    }
    const span = Math.max(0.001, maxVal - minVal)
    return Math.max(2, Math.min(98, ((val - minVal) / span) * 100))
  }

  const ticks = isRatio
    ? [0.5, 1, 2, 4].filter(t => t >= minVal * 0.9 && t <= maxVal * 1.05)
    : [0, Math.round(maxVal * 0.25), Math.round(maxVal * 0.5), Math.round(maxVal * 0.75), Math.round(maxVal)]

  return (
    <div className="rounded-lg border border-border bg-card p-4" data-testid="clinical-forest-plot">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-foreground">{title}</h4>
          {subtitle ? <p className="text-xs text-muted-foreground">{subtitle}</p> : null}
        </div>
        <span className="text-[11px] text-muted-foreground">
          {isRatio
            ? (zh ? '对数刻度 · 95% 置信区间' : 'Log scale · 95% CI')
            : (zh ? '点估计与置信区间 / 分布对比' : 'Point estimates & intervals')}
        </span>
      </div>

      <div className="divide-y divide-border/60">
        {rows.map((row) => {
          const cx = xPos(row.estimate)
          const loX = row.ciLower !== undefined ? xPos(row.ciLower) : cx
          const hiX = row.ciUpper !== undefined ? xPos(row.ciUpper) : cx
          const refX = refVal !== undefined ? xPos(refVal) : undefined
          const sqSize = row.sampleSize
            ? Math.max(6, Math.min(12, 6 + Math.sqrt(row.sampleSize / maxN) * 6))
            : 8
          const unit = row.unit ?? ''
          const ciText = row.ciLower !== undefined && row.ciUpper !== undefined
            ? `${row.estimate.toFixed(1)}${unit} (${row.ciLower.toFixed(1)}–${row.ciUpper.toFixed(1)})`
            : `${row.estimate.toFixed(1)}${unit}`

          return (
            <div
              className="grid grid-cols-1 items-center gap-2 py-2.5 sm:grid-cols-[minmax(0,180px)_minmax(0,1fr)_136px]"
              key={row.label}
            >
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-foreground">{row.label}</div>
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                  {row.sampleSize !== undefined ? <span>n = {row.sampleSize.toLocaleString()}</span> : null}
                  {row.note ? <span className="truncate">{row.note}</span> : null}
                </div>
              </div>

              <div className="relative h-7 w-full">
                <svg
                  aria-label={`${row.label}: ${ciText}`}
                  className="h-full w-full overflow-visible"
                  preserveAspectRatio="none"
                  role="img"
                  viewBox="0 0 100 28"
                >
                  {/* Baseline track */}
                  <line
                    stroke="var(--border)"
                    strokeWidth="1"
                    vectorEffect="non-scaling-stroke"
                    x1="0"
                    x2="100"
                    y1="14"
                    y2="14"
                  />
                  {/* Reference line (e.g. aOR = 1.0) */}
                  {refX !== undefined ? (
                    <line
                      stroke="var(--muted-foreground)"
                      strokeDasharray="2 2"
                      strokeWidth="1"
                      vectorEffect="non-scaling-stroke"
                      x1={refX}
                      x2={refX}
                      y1="2"
                      y2="26"
                    />
                  ) : null}
                  {isRatio || (row.ciLower !== undefined && row.ciUpper !== undefined) ? (
                    <>
                      {/* CI Whisker */}
                      <line
                        stroke="var(--info)"
                        strokeWidth="1.75"
                        vectorEffect="non-scaling-stroke"
                        x1={loX}
                        x2={hiX}
                        y1="14"
                        y2="14"
                      />
                      {/* Whisker end caps */}
                      <line
                        stroke="var(--info)"
                        strokeWidth="1.5"
                        vectorEffect="non-scaling-stroke"
                        x1={loX}
                        x2={loX}
                        y1="10"
                        y2="18"
                      />
                      <line
                        stroke="var(--info)"
                        strokeWidth="1.5"
                        vectorEffect="non-scaling-stroke"
                        x1={hiX}
                        x2={hiX}
                        y1="10"
                        y2="18"
                      />
                    </>
                  ) : (
                    /* Rate / prevalence bar */
                    <rect
                      fill="var(--info)"
                      fillOpacity="0.82"
                      height="8"
                      rx="1.5"
                      width={Math.max(1.5, cx)}
                      x="0"
                      y="10"
                    />
                  )}
                </svg>
                {/* Crisp non-distorted square marker */}
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-[2px] bg-info shadow-2xs"
                  style={{
                    left: `${cx}%`,
                    width: `${sqSize}px`,
                    height: `${sqSize}px`,
                  }}
                />
              </div>

              <div className="text-right font-mono text-xs text-foreground tabular-nums">
                {ciText}
              </div>
            </div>
          )
        })}
      </div>

      {/* Axis ticks */}
      <div className="mt-2 grid grid-cols-1 sm:grid-cols-[minmax(0,180px)_minmax(0,1fr)_136px]">
        <span />
        <div className="relative h-4 text-[10px] text-muted-foreground tabular-nums">
          {ticks.map(t => (
            <span
              className="absolute -translate-x-1/2"
              key={t}
              style={{ left: `${xPos(t)}%` }}
            >
              {t}{!isRatio && rows[0]?.unit ? rows[0].unit : ''}
            </span>
          ))}
        </div>
        <span className="text-right text-[10px] text-muted-foreground">
          {isRatio ? (zh ? '效应量 (95% CI)' : 'Estimate (95% CI)') : (zh ? '估值' : 'Estimate')}
        </span>
      </div>
    </div>
  )
}
