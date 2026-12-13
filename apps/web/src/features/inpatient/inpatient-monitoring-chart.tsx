import type {
  InpatientMonitoringEventMarker,
  InpatientVitalSignsHistoryItem,
} from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { useEffect, useState } from 'react'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  consciousnessLabel,
  mewsBadgeClass,
  mewsRiskLabel,
  oxygenSupportLabel,
  shiftLabel,
} from './inpatient-monitoring-labels.ts'

interface Props {
  events: readonly InpatientMonitoringEventMarker[]
  locale: WorkspaceLocale
  vitals: readonly InpatientVitalSignsHistoryItem[]
}

const CHART_WIDTH = 760
const PAD_LEFT = 54
const PAD_RIGHT = 24
const TOP_BAND_TOP = 18
const TOP_BAND_BOTTOM = 114
const BOTTOM_BAND_TOP = 144
const BOTTOM_BAND_BOTTOM = 258
const CHART_HEIGHT = 286

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function mapLinear(value: number, domainMin: number, domainMax: number, rangeStart: number, rangeEnd: number): number {
  const clamped = clamp(value, domainMin, domainMax)
  const ratio = (clamped - domainMin) / (domainMax - domainMin)
  return rangeStart + ratio * (rangeEnd - rangeStart)
}

export function InpatientMonitoringChart({ events, locale, vitals }: Props): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null)

  useEffect(() => {
    const latest = vitals.at(-1)?.revision ?? null
    setSelectedRevision(current => (vitals.some(v => v.revision === current) ? current : latest))
  }, [vitals])

  if (vitals.length === 0) {
    return (
      <div className="rounded-lg border border-dashed bg-muted/20 px-4 py-8 text-center text-sm text-muted-foreground">
        {t('当前时段尚无生命体征记录，可点击上方「录体征」登记本次班次测量值。', 'No vital sign readings in this range yet.')}
      </div>
    )
  }

  const plotWidth = CHART_WIDTH - PAD_LEFT - PAD_RIGHT
  const timestamps = vitals.map(item => Date.parse(item.recordedAt))
  const minTs = Math.min(...timestamps)
  const maxTs = Math.max(...timestamps)
  const spanTs = maxTs - minTs

  const xForPoint = (index: number, iso: string): number => {
    if (vitals.length === 1) return PAD_LEFT + plotWidth / 2
    if (spanTs < 60_000) {
      return PAD_LEFT + (index / (vitals.length - 1)) * plotWidth
    }
    const ts = Date.parse(iso)
    return PAD_LEFT + clamp((ts - minTs) / spanTs, 0, 1) * plotWidth
  }

  const yTemp = (tempC: number) => mapLinear(tempC, 35.0, 40.0, TOP_BAND_BOTTOM, TOP_BAND_TOP)
  const yBpHr = (val: number) => mapLinear(val, 35, 190, BOTTOM_BAND_BOTTOM, BOTTOM_BAND_TOP)

  const points = vitals.map((item, index) => {
    const x = xForPoint(index, item.recordedAt)
    return {
      item,
      x,
      yDbp: yBpHr(item.bloodPressure.diastolicMmHg),
      yHr: yBpHr(item.pulseBpm),
      ySbp: yBpHr(item.bloodPressure.systolicMmHg),
      yTemp: yTemp(item.temperatureC),
    }
  })

  const tempPolyline = points.map(p => `${p.x.toFixed(1)},${p.yTemp.toFixed(1)}`).join(' ')
  const hrPolyline = points.map(p => `${p.x.toFixed(1)},${p.yHr.toFixed(1)}`).join(' ')

  const visibleEvents = spanTs > 0
    ? events
        .map((ev) => {
          const ts = Date.parse(ev.occurredAt)
          if (ts < minTs - 3_600_000 || ts > maxTs + 3_600_000) return null
          const x = PAD_LEFT + clamp((ts - minTs) / spanTs, 0.02, 0.98) * plotWidth
          return { event: ev, x }
        })
        .filter((entry): entry is { event: InpatientMonitoringEventMarker; x: number } => entry !== null)
    : []

  const activePoint =
    points.find(p => p.item.revision === selectedRevision)?.item
    ?? vitals.at(-1)!

  return (
    <div className="space-y-3">
      {/* Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-full bg-info" aria-hidden="true" />
            {t('体温 (°C)', 'Temp (°C)')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-full bg-destructive" aria-hidden="true" />
            {t('心率 (次/分)', 'HR (bpm)')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-1.5 rounded-xs bg-primary/70" aria-hidden="true" />
            {t('血压范围 SBP–DBP (mmHg)', 'BP range SBP–DBP (mmHg)')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-3 border-t border-dashed border-warning" aria-hidden="true" />
            {t('警戒阈值线（38.5°C / 60–100 bpm）', 'Thresholds (38.5°C / 60–100 bpm)')}
          </span>
        </div>
        <span className="tabular-nums">
          {t(`共 ${vitals.length} 次测量`, `${vitals.length} readings`)}
        </span>
      </div>

      {/* Responsive SVG Multi-band Temperature & Vitals Sheet */}
      <div className="overflow-x-auto rounded-lg border bg-card p-2">
        <svg
          role="img"
          aria-label={t('住院生命体征趋势图（体温、心率、血压与临床事件）', 'Inpatient vital signs trend chart')}
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          className="h-auto min-w-[560px] w-full select-none"
        >
          {/* Top band: Temperature */}
          <rect
            x={PAD_LEFT}
            y={TOP_BAND_TOP}
            width={plotWidth}
            height={TOP_BAND_BOTTOM - TOP_BAND_TOP}
            className="fill-muted/20 stroke-border"
            strokeWidth={1}
          />
          {[36.0, 37.0, 38.5, 40.0].map((tick) => {
            const y = yTemp(tick)
            const isFeverLine = tick === 38.5
            const isBaseline = tick === 37.0
            return (
              <g key={`t-${tick}`}>
                <line
                  x1={PAD_LEFT}
                  x2={PAD_LEFT + plotWidth}
                  y1={y}
                  y2={y}
                  className={cn(
                    isFeverLine ? 'stroke-warning/70' : isBaseline ? 'stroke-info/40' : 'stroke-border/60',
                  )}
                  strokeWidth={isFeverLine ? 1.25 : 1}
                  strokeDasharray={isFeverLine || isBaseline ? '4 3' : undefined}
                />
                <text
                  x={PAD_LEFT - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-muted-foreground text-[10px] tabular-nums"
                >
                  {tick.toFixed(1)}°
                </text>
              </g>
            )
          })}

          {/* Bottom band: HR & BP */}
          <rect
            x={PAD_LEFT}
            y={BOTTOM_BAND_TOP}
            width={plotWidth}
            height={BOTTOM_BAND_BOTTOM - BOTTOM_BAND_TOP}
            className="fill-muted/20 stroke-border"
            strokeWidth={1}
          />
          {/* Shaded 60-100 bpm normal HR band */}
          <rect
            x={PAD_LEFT}
            y={yBpHr(100)}
            width={plotWidth}
            height={yBpHr(60) - yBpHr(100)}
            className="fill-success/8"
          />
          {[60, 100, 140, 180].map((tick) => {
            const y = yBpHr(tick)
            return (
              <g key={`bp-${tick}`}>
                <line
                  x1={PAD_LEFT}
                  x2={PAD_LEFT + plotWidth}
                  y1={y}
                  y2={y}
                  className="stroke-border/60"
                  strokeWidth={1}
                  strokeDasharray={tick === 60 || tick === 100 ? '3 3' : undefined}
                />
                <text
                  x={PAD_LEFT - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-muted-foreground text-[10px] tabular-nums"
                >
                  {tick}
                </text>
              </g>
            )
          })}

          {/* Clinical event markers */}
          {visibleEvents.map(({ event, x }) => (
            <g key={event.id}>
              <line
                x1={x}
                x2={x}
                y1={TOP_BAND_TOP}
                y2={BOTTOM_BAND_BOTTOM}
                className="stroke-warning/60"
                strokeWidth={1.25}
                strokeDasharray="3 3"
              />
              <text
                x={clamp(x + 4, PAD_LEFT + 4, CHART_WIDTH - PAD_RIGHT - 90)}
                y={BOTTOM_BAND_TOP - 8}
                className="fill-warning text-[10px] font-medium"
              >
                ★ {zh ? event.labelZh : event.labelEn}
              </text>
            </g>
          ))}

          {/* Temperature polyline */}
          {points.length > 1 ? (
            <polyline
              fill="none"
              points={tempPolyline}
              className="stroke-info"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}

          {/* HR polyline */}
          {points.length > 1 ? (
            <polyline
              fill="none"
              points={hrPolyline}
              className="stroke-destructive"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}

          {/* Per-reading BP stems, dots & time labels */}
          {points.map(({ item, x, yDbp, yHr, ySbp, yTemp: yT }) => {
            const isSelected = item.revision === activePoint.revision
            const hrAbnormal = item.pulseBpm < 55 || item.pulseBpm >= 110
            const tempAbnormal = item.temperatureC >= 38.5 || item.temperatureC < 35.5
            const timeShort = formatShanghaiMinute(item.recordedAt).slice(5)
            return (
              <g
                key={item.revision}
                className="cursor-pointer"
                onClick={() => setSelectedRevision(item.revision)}
              >
                <title>
                  {`${timeShort} | T ${item.temperatureC.toFixed(1)}°C | HR ${item.pulseBpm} | BP ${item.bloodPressure.systolicMmHg}/${item.bloodPressure.diastolicMmHg} | SpO2 ${item.oxygenSaturationPct}% | MEWS ${item.mews.total}`}
                </title>
                {isSelected ? (
                  <line
                    x1={x}
                    x2={x}
                    y1={TOP_BAND_TOP}
                    y2={BOTTOM_BAND_BOTTOM}
                    className="stroke-primary/35"
                    strokeWidth={2}
                  />
                ) : null}

                {/* BP vertical stem + top/bottom caps */}
                <line
                  x1={x}
                  x2={x}
                  y1={ySbp}
                  y2={yDbp}
                  className="stroke-primary/65"
                  strokeWidth={isSelected ? 4 : 3}
                  strokeLinecap="round"
                />
                <circle cx={x} cy={ySbp} r={2.5} className="fill-primary" />
                <circle cx={x} cy={yDbp} r={2.5} className="fill-primary" />

                {/* Temp dot */}
                {tempAbnormal ? (
                  <circle cx={x} cy={yT} r={7} className="fill-warning/20 stroke-warning" strokeWidth={1.25} />
                ) : null}
                <circle
                  cx={x}
                  cy={yT}
                  r={isSelected ? 4.5 : 3.5}
                  className={cn(tempAbnormal ? 'fill-warning' : 'fill-info', 'stroke-background')}
                  strokeWidth={1.5}
                />

                {/* HR dot */}
                {hrAbnormal ? (
                  <circle cx={x} cy={yHr} r={7.5} className="fill-destructive/15 stroke-destructive" strokeWidth={1.25} />
                ) : null}
                <circle
                  cx={x}
                  cy={yHr}
                  r={isSelected ? 4.5 : 3.5}
                  className="fill-destructive stroke-background"
                  strokeWidth={1.5}
                />

                {/* Time axis tick label */}
                <text
                  x={x}
                  y={CHART_HEIGHT - 10}
                  textAnchor="middle"
                  className={cn(
                    'text-[10px] tabular-nums',
                    isSelected ? 'fill-foreground font-semibold' : 'fill-muted-foreground',
                  )}
                >
                  {timeShort}
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      {/* Point selector strip (keyboard accessible) + Selected reading detail inspector */}
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('选择生命体征时间点', 'Select vital sign timepoint')}>
        {vitals.map((item) => {
          const isSelected = item.revision === activePoint.revision
          return (
            <Button
              key={item.revision}
              type="button"
              size="xs"
              variant={isSelected ? 'default' : 'outline'}
              onClick={() => setSelectedRevision(item.revision)}
              className="tabular-nums"
            >
              {formatShanghaiMinute(item.recordedAt).slice(5)} · {shiftLabel(item.shiftCode, locale)}
            </Button>
          )
        })}
      </div>

      <div
        aria-label={t('选中时间点体征详情', 'Selected vital reading detail')}
        className="rounded-lg border bg-muted/20 p-3 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 font-medium text-foreground">
            <span className="tabular-nums">{formatShanghaiMinute(activePoint.recordedAt)}</span>
            <Badge variant="outline">{shiftLabel(activePoint.shiftCode, locale)}</Badge>
            <Badge variant="outline" className={mewsBadgeClass(activePoint.mews.riskLevel)}>
              MEWS {activePoint.mews.total} · {mewsRiskLabel(activePoint.mews.riskLevel, locale)}
            </Badge>
            {activePoint.recordedByDisplay ? (
              <span className="font-normal text-muted-foreground">
                {t('记录人：', 'Recorded by: ')}{activePoint.recordedByDisplay}
              </span>
            ) : null}
          </div>
          <span className="text-muted-foreground">
            {zh ? activePoint.mews.actionZh : activePoint.mews.actionEn}
          </span>
        </div>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
          <div>
            <span className="text-muted-foreground">{t('体温', 'Temp')}</span>
            <p className="font-semibold tabular-nums">{activePoint.temperatureC.toFixed(1)} °C</p>
          </div>
          <div>
            <span className="text-muted-foreground">{t('心率', 'HR')}</span>
            <p className={cn('font-semibold tabular-nums', (activePoint.pulseBpm < 55 || activePoint.pulseBpm >= 110) && 'text-warning')}>
              {activePoint.pulseBpm} {t('次/分', 'bpm')}
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">{t('血压', 'BP')}</span>
            <p className="font-semibold tabular-nums">
              {activePoint.bloodPressure.systolicMmHg}/{activePoint.bloodPressure.diastolicMmHg} mmHg
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">{t('呼吸 / 血氧', 'RR / SpO2')}</span>
            <p className="font-semibold tabular-nums">
              {activePoint.respirationBpm}/min · {activePoint.oxygenSaturationPct}%
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">{t('意识 / 氧疗', 'AVPU / O2')}</span>
            <p className="font-medium">
              {consciousnessLabel(activePoint.consciousness, locale)} · {oxygenSupportLabel(activePoint.oxygenSupport, locale)}
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">{t('疼痛 NRS', 'Pain NRS')}</span>
            <p className="font-semibold tabular-nums">
              {activePoint.painNrs !== undefined ? `${activePoint.painNrs} / 10` : '—'}
            </p>
          </div>
        </div>
        {activePoint.note ? (
          <p className="mt-2 border-t pt-2 text-muted-foreground">
            {t('床旁备注：', 'Note: ')}{activePoint.note}
          </p>
        ) : null}
      </div>
    </div>
  )
}
