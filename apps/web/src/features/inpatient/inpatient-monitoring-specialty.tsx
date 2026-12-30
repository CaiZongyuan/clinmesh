import type { InpatientStage } from '@clinmesh/contracts/agent'
import { clinicalScoreBundleSchema } from '@clinmesh/contracts/clinical-scores'
import { inpatientAngiographyReportsSchema } from '@clinmesh/contracts/inpatient-angiography'
import type { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQuery } from '@tanstack/react-query'
import {
  ActivityIcon,
  ArrowRightIcon,
  FlaskConicalIcon,
  HeartPulseIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from 'lucide-react'
import type { z } from 'zod'
import { apiGet } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

interface LabGaugeEntry {
  readonly code: string
  readonly display: string
  readonly interpretation: string
  readonly numericValue: number | null
  readonly previousValueText: string | null
  readonly refHigh: number | null
  readonly refLow: number | null
  readonly refText: string
  readonly trend: 'up' | 'down' | 'flat' | null
  readonly unit: string
  readonly valueText: string
}

function parseRefBounds(rangeText: string | undefined): { high: number | null; low: number | null } {
  if (!rangeText) return { high: null, low: null }
  const between = rangeText.match(/(\d+(?:\.\d+)?)\s*[-–~]\s*(\d+(?:\.\d+)?)/)
  if (between) {
    return { high: Number(between[2]), low: Number(between[1]) }
  }
  const less = rangeText.match(/[<≤]\s*(\d+(?:\.\d+)?)/)
  if (less) {
    return { high: Number(less[1]), low: 0 }
  }
  const greater = rangeText.match(/[>≥]\s*(\d+(?:\.\d+)?)/)
  if (greater) {
    return { high: Number(greater[1]) * 2, low: Number(greater[1]) }
  }
  return { high: null, low: null }
}

function extractLatestLabGauges(
  investigations: z.infer<typeof inpatientInvestigationsSchema> | undefined,
): LabGaugeEntry[] {
  if (!investigations) return []
  const byKey = new Map<string, LabGaugeEntry>()
  const sortedReqs = [...investigations.laboratoryRequests]
    .filter(req => req.status !== 'cancelled' && req.report !== undefined)
    .sort((a, b) => Date.parse(a.report?.issuedAt ?? '') - Date.parse(b.report?.issuedAt ?? ''))
  for (const req of sortedReqs) {
    if (!req.report) continue
    for (const item of req.report.results) {
      const numericValue = typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null
      const valueText = numericValue !== null
        ? (Math.abs(numericValue) < 1 ? numericValue.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : String(Number(numericValue.toFixed(2))))
        : typeof item.value === 'object' && item.value !== null && 'display' in item.value
          ? String(item.value.display)
          : String(item.value)
      const refText = item.referenceRange?.text ?? ''
      const refLow = 'low' in item.referenceRange && typeof item.referenceRange.low === 'number'
        ? item.referenceRange.low
        : parseRefBounds(refText).low
      const refHigh = 'high' in item.referenceRange && typeof item.referenceRange.high === 'number'
        ? item.referenceRange.high
        : parseRefBounds(refText).high
      const key = item.code || item.display
      const prior = byKey.get(key)
      let trend: LabGaugeEntry['trend'] = null
      if (prior && prior.numericValue !== null && numericValue !== null) {
        if (numericValue > prior.numericValue) trend = 'up'
        else if (numericValue < prior.numericValue) trend = 'down'
        else trend = 'flat'
      }
      byKey.set(key, {
        code: item.code,
        display: item.display || item.code,
        interpretation: item.interpretation,
        numericValue,
        previousValueText: prior ? prior.valueText : null,
        refHigh,
        refLow,
        refText: refText || (refLow !== null && refHigh !== null ? `${refLow}–${refHigh}` : '—'),
        trend,
        unit: 'unit' in item ? (item.unit?.display ?? '') : '',
        valueText,
      })
    }
  }
  const list = [...byKey.values()]
  list.sort((a, b) => {
    const rank = (interp: string) => (interp === 'high' || interp === 'low' || interp === 'abnormal' ? 0 : 1)
    return rank(a.interpretation) - rank(b.interpretation)
  })
  return list.slice(0, 8)
}

function LabMicroGaugeBar({ entry }: { entry: LabGaugeEntry }): React.JSX.Element {
  if (entry.numericValue === null || entry.refLow === null || entry.refHigh === null || entry.refHigh <= entry.refLow) {
    return <div className="h-2 rounded-full bg-muted" />
  }
  const span = entry.refHigh - entry.refLow
  const domainMin = Math.max(0, entry.refLow - span * 0.65)
  const domainMax = entry.refHigh + span * 0.65
  const totalSpan = Math.max(0.0001, domainMax - domainMin)
  const normLeft = ((entry.refLow - domainMin) / totalSpan) * 100
  const normWidth = ((entry.refHigh - entry.refLow) / totalSpan) * 100
  const dotLeft = Math.max(3, Math.min(97, ((entry.numericValue - domainMin) / totalSpan) * 100))
  const isAbnormal = entry.interpretation !== 'normal'

  return (
    <div className="relative h-2 w-full rounded-full border border-border/70 bg-muted/60">
      <div
        className="absolute inset-y-0 rounded-full border-x border-success/40 bg-success/20"
        style={{ left: `${normLeft.toFixed(1)}%`, width: `${Math.max(8, normWidth).toFixed(1)}%` }}
      />
      <span
        className={cn(
          'absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-card',
          isAbnormal ? 'bg-destructive' : 'bg-success',
        )}
        style={{ left: `${dotLeft.toFixed(1)}%` }}
      />
    </div>
  )
}

export function InpatientMonitoringSpecialtySection({
  admissionId,
  investigations,
  locale,
  onAskAi,
  onOpenStage,
  scope,
}: {
  admissionId: string
  investigations: z.infer<typeof inpatientInvestigationsSchema> | undefined
  locale: WorkspaceLocale
  onAskAi?: ((prompt: string) => void) | undefined
  onOpenStage?: ((stage: InpatientStage) => void) | undefined
  scope: readonly unknown[]
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)

  const angiography = useQuery({
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/inpatient/admissions/${admissionId}/angiography-reports`,
      inpatientAngiographyReportsSchema,
      signal,
    ),
    queryKey: [...scope, admissionId, 'angiography-reports'],
    retry: false,
  })

  const scores = useQuery({
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/inpatient/admissions/${admissionId}/clinical-scores`,
      clinicalScoreBundleSchema,
      signal,
    ),
    queryKey: [...scope, admissionId, 'clinical-scores-monitoring'],
    retry: false,
  })

  const labEntries = extractLatestLabGauges(investigations)
  const examSummaries = [
    ...(investigations?.examinationRequests ?? [])
      .filter(req => req.status !== 'cancelled' && req.report !== undefined)
      .map(req => ({
        conclusion: req.report?.impression || req.report?.findings || '',
        id: `exam-${req.id}`,
        title: req.service.name,
      })),
    ...(investigations?.imagingRequests ?? [])
      .filter(req => req.status !== 'cancelled' && req.report !== undefined)
      .map(req => ({
        conclusion: req.report?.impression || req.report?.findings || '',
        id: `img-${req.id}`,
        title: req.service.name,
      })),
  ]
  const latestAngio = angiography.data?.reports.find(r => r.status === 'final' || r.status === 'partial')
  const scoreItems = scores.data?.scores ?? []
  const completeScoreCount = scoreItems.filter(s => s.status === 'complete').length

  return (
    <div className="grid gap-4 lg:grid-cols-12">
      {/* Left 7 cols: Key Labs Micro-Gauges + ECG / TTE / CAG Structured Conclusions */}
      <Card className="lg:col-span-7">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
          <div>
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <FlaskConicalIcon aria-hidden="true" className="size-4 text-info" />
              {t('关键检验趋势与专科检查结论', 'Key labs & specialty study findings')}
            </CardTitle>
            <CardDescription className="text-xs">
              {t('自动聚合在院肌酐/血钾/心肌标志物/血脂微标尺及心电图、超声心动图、冠脉造影结论', 'Aggregates inpatient labs with reference-band micro-gauges plus ECG, TTE, and CAG summaries')}
            </CardDescription>
          </div>
          {onOpenStage ? (
            <Button size="xs" type="button" variant="outline" onClick={() => onOpenStage('investigations')}>
              <span>{t('全部检验检查', 'All investigations')}</span>
              <ArrowRightIcon aria-hidden="true" className="size-3" />
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {labEntries.length > 0 ? (
            <div className="space-y-1.5">
              {labEntries.map((entry) => {
                const isAbn = entry.interpretation !== 'normal'
                return (
                  <div
                    key={`${entry.code}-${entry.display}`}
                    className={cn(
                      'grid grid-cols-[minmax(0,1.25fr)_auto_minmax(64px,1fr)_auto] items-center gap-2 rounded-md border px-2.5 py-1.5',
                      isAbn ? 'border-warning/45 bg-warning/10' : 'border-border/80 bg-muted/20',
                    )}
                  >
                    <span className="truncate font-medium text-foreground" title={entry.display}>
                      {entry.display}
                    </span>
                    <span
                      className={cn(
                        'whitespace-nowrap font-semibold tabular-nums',
                        isAbn ? 'text-destructive' : 'text-foreground',
                      )}
                    >
                      {entry.valueText}
                      {entry.unit ? <span className="ml-0.5 text-[10px] font-normal text-muted-foreground">{entry.unit}</span> : null}
                      {entry.previousValueText !== null && entry.trend !== null ? (
                        <span
                          className={cn(
                            'ml-1 text-[10px] font-medium',
                            entry.trend === 'up' ? 'text-destructive' : entry.trend === 'down' ? 'text-success' : 'text-muted-foreground',
                          )}
                          title={t(`前次 ${entry.previousValueText}`, `Previous ${entry.previousValueText}`)}
                        >
                          {entry.trend === 'up' ? '↑' : entry.trend === 'down' ? '↓' : '→'}
                          {entry.previousValueText}
                        </span>
                      ) : null}
                    </span>
                    <LabMicroGaugeBar entry={entry} />
                    <div className="flex items-center justify-end gap-1.5">
                      <span className="hidden text-[10px] tabular-nums text-muted-foreground sm:inline">
                        {entry.refText}
                      </span>
                      {isAbn && onAskAi ? (
                        <Button
                          className="h-5 gap-1 rounded-full border-info/40 bg-info/10 px-2 text-[10px] text-info hover:bg-info/20"
                          size="xs"
                          type="button"
                          variant="outline"
                          onClick={() => onAskAi(
                            t(
                              `请结合当前在院生命体征与用药，解读「${entry.display} ${entry.valueText} ${entry.unit}（参考区间 ${entry.refText}）」的异常原因与处理建议。`,
                              `Interpret abnormal ${entry.display} (${entry.valueText} ${entry.unit}, ref ${entry.refText}) in the context of current vitals and medications.`,
                            ),
                          )}
                        >
                          <SparklesIcon aria-hidden="true" className="size-2.5" />
                          <span>{t('解读', 'Explain')}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="rounded-md border border-dashed px-3 py-3 text-center text-muted-foreground">
              {t('当前暂无已回报检验指标，开立并回报后将自动在此展示。', 'No reported lab metrics yet.')}
            </p>
          )}

          {/* ECG / TTE / Coronary Angiography Structured Conclusions */}
          {(examSummaries.length > 0 || latestAngio) ? (
            <div className="space-y-2 border-t border-border/70 pt-2.5">
              <p className="flex items-center gap-1.5 font-medium text-muted-foreground">
                <HeartPulseIcon aria-hidden="true" className="size-3.5 text-destructive" />
                {t('心电图 / 心超 / 冠脉造影结构化结论', 'ECG / TTE / Coronary angiography conclusions')}
              </p>
              {examSummaries.map(exam => (
                <div key={exam.id} className="rounded-md border border-border/80 bg-muted/20 px-2.5 py-2">
                  <div className="font-semibold text-foreground">{exam.title}</div>
                  <p className="mt-0.5 text-muted-foreground">{exam.conclusion || t('已完成检查报告', 'Report finalized')}</p>
                </div>
              ))}
              {latestAngio ? (
                <div className="rounded-md border border-info/40 bg-info/10 px-2.5 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      {t('冠状动脉造影及生理学报告', 'Coronary angiography & physiology report')}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {latestAngio.vessels
                        .filter(v => v.stenosisPercent >= 50 || (v.ffr !== undefined && v.ffr !== null))
                        .map((v, idx) => (
                          <Badge key={`${v.vessel}-${idx}`} className="text-[10px] tabular-nums" variant="outline">
                            {v.segment} {v.stenosisPercent}%
                            {v.ffr !== undefined && v.ffr !== null ? ` · FFR ${v.ffr.toFixed(2)}` : ''}
                          </Badge>
                        ))}
                    </div>
                  </div>
                  {latestAngio.conclusion ? (
                    <p className="mt-1 text-foreground/90">{latestAngio.conclusion}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Right 5 cols: Promoted 6 Deterministic Clinical Risk Scores */}
      <Card className="lg:col-span-5">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
          <div>
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <ShieldCheckIcon aria-hidden="true" className="size-4 text-success" />
              {t('专科临床风险评分', 'Clinical risk scores')}
            </CardTitle>
            <CardDescription className="text-xs">
              {t('由在院客观体征、肌酐与风险评估自动确定性计算', 'Deterministic scores computed from inpatient observations')}
            </CardDescription>
          </div>
          {scoreItems.length > 0 ? (
            <Badge className="tabular-nums text-[11px]" variant="outline">
              {t(`已就绪 ${completeScoreCount}/${scoreItems.length}`, `${completeScoreCount}/${scoreItems.length} ready`)}
            </Badge>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-2 text-xs">
          {scoreItems.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-md border border-dashed px-3 py-6 text-center text-muted-foreground">
              <ActivityIcon aria-hidden="true" className="size-4" />
              <p>{t('完善基线体征、肌酐及风险评估后自动展示 6 项评分。', 'Complete vitals, labs, and risk assessment to compute all 6 scores.')}</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {scoreItems.map((score) => {
                const isComplete = score.status === 'complete'
                const isHigh = isComplete && /high|severe|g4|g5|g3b|above/i.test(score.tierCode)
                const isWarn = isComplete && !isHigh && /mod|inter|g3a|border/i.test(score.tierCode)
                return (
                  <div
                    key={score.id}
                    className={cn(
                      'flex flex-col justify-between gap-1 rounded-md border p-2.5',
                      isHigh
                        ? 'border-destructive/40 bg-destructive/10'
                        : isWarn
                          ? 'border-warning/40 bg-warning/10'
                          : isComplete
                            ? 'border-border bg-muted/20'
                            : 'border-dashed border-border/80 bg-muted/10',
                    )}
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <span className="font-medium text-foreground">{zh ? score.titleZh : score.titleEn}</span>
                      {isComplete ? (
                        <Badge
                          className={cn(
                            'shrink-0 text-[10px]',
                            isHigh
                              ? 'border-destructive/50 text-destructive'
                              : isWarn
                                ? 'border-warning/50 text-warning'
                                : 'border-success/40 text-success',
                          )}
                          variant="outline"
                        >
                          {zh ? score.tierLabelZh : score.tierLabelEn}
                        </Badge>
                      ) : (
                        <Badge className="shrink-0 text-[10px]" variant="outline">
                          {t(`缺 ${score.missingInputs.length} 项`, `${score.missingInputs.length} missing`)}
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-baseline justify-between gap-1">
                      {isComplete ? (
                        <span className="text-sm font-bold tabular-nums text-foreground">
                          {Number(score.value.toFixed(1))}
                          <span className="ml-0.5 text-[10px] font-normal text-muted-foreground">{score.unit}</span>
                        </span>
                      ) : (
                        <span className="text-[11px] text-muted-foreground">{t('待补全评估项', 'Incomplete')}</span>
                      )}
                    </div>
                    <p className="line-clamp-2 text-[11px] text-muted-foreground">
                      {zh ? score.summaryZh : score.summaryEn}
                    </p>
                  </div>
                )
              })}
            </div>
          )}
          {onOpenStage ? (
            <div className="flex justify-end pt-1">
              <Button size="xs" type="button" variant="ghost" onClick={() => onOpenStage('orders')}>
                <span>{t('补充风险评估项', 'Edit risk assessment')}</span>
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}
