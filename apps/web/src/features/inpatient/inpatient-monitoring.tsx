import type { InpatientStage } from '@clinmesh/contracts/agent'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import type {
  InpatientFluidBalanceMode,
  InpatientGlucoseSlot,
  InpatientMonitoringBundle,
} from '@clinmesh/contracts/inpatient-monitoring'
import {
  NURSING_DAY_BOUNDARY_HOUR,
  resolveShanghaiFluidStatDay,
  summarizeFluidBalancesByBoundary,
  summarizeRolling24hFluidBalance,
} from '@clinmesh/core/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { DateRangePickerField, type DateRangePickerPreset } from '@clinmesh/ui/components/date-picker'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckIcon,
  ClipboardCheckIcon,
  DropletsIcon,
  HeartPulseIcon,
  PlusIcon,
  ShieldAlertIcon,
  SparklesIcon,
  StethoscopeIcon,
} from 'lucide-react'
import { lazy, Suspense, useMemo, useState } from 'react'
import type { z } from 'zod'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type {
  InpatientMarSwimlaneItem,
  InpatientThreeTestPrintMeta,
} from './inpatient-monitoring-chart.tsx'

const loadMonitoringCharts = () => import('./inpatient-monitoring-chart.tsx')
const InpatientMonitoringChart = lazy(() => loadMonitoringCharts().then(m => ({ default: m.InpatientMonitoringChart })))
const InpatientThreeTestSheet = lazy(() => loadMonitoringCharts().then(m => ({ default: m.InpatientThreeTestSheet })))
const InpatientFluidIoChart = lazy(() => loadMonitoringCharts().then(m => ({ default: m.InpatientFluidIoChart })))
const InpatientGlucoseChart = lazy(() => loadMonitoringCharts().then(m => ({ default: m.InpatientGlucoseChart })))
import {
  MONITORING_TRACK_REGISTRY,
  resolveTrackVisible,
  useMonitoringTrackPrefsStore,
} from './inpatient-monitoring-track-registry.ts'
import {
  RecordDailyCareDialog,
  RecordFluidIoDialog,
  RecordGlucoseDialog,
  RecordVitalSignsDialog,
} from './inpatient-monitoring-dialogs.tsx'
import { InpatientMonitoringSpecialtySection } from './inpatient-monitoring-specialty.tsx'
import {
  activityLevelLabel,
  careEntryKindLabel,
  consciousnessLabel,
  dietStatusLabel,
  fluidCategoryLabel,
  fluidDirectionLabel,
  formatShortShanghaiDay,
  glucoseFlagClass,
  glucoseFlagLabel,
  glucoseSlotLabel,
  mewsBadgeClass,
  mewsRiskLabel,
  nursingLevelLabel,
  punctureBleedingLabel,
  punctureLimbLabel,
  puncturePulseLabel,
  punctureSiteAlertState,
  shiftLabel,
  skinStatusLabel,
} from './inpatient-monitoring-labels.ts'

type Write = ReturnType<typeof useInpatientWriteIntent>

const GLUCOSE_SLOTS: readonly InpatientGlucoseSlot[] = [
  'fasting',
  'post-breakfast',
  'pre-lunch',
  'post-lunch',
  'pre-dinner',
  'post-dinner',
  'bedtime',
  'random',
]

/**
 * Compact persistent alert strip shown in the inpatient header across all tabs.
 * Surfaces only abnormal / high-acuity monitoring findings (special nursing, elevated MEWS,
 * abnormal 24h fluid balance, and active watch flags) so routine baselines do not crowd the header.
 */
export function InpatientMonitoringHeaderAnchor({
  bundle,
  locale,
  onOpenMonitoring,
}: {
  bundle: InpatientMonitoringBundle | undefined
  locale: WorkspaceLocale
  onOpenMonitoring: () => void
}): React.JSX.Element | null {
  if (!bundle) return null
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const { summary } = bundle
  const showSpecialNursing = summary.currentNursingLevel === 'special'
  const showMewsAlert = summary.latestMews !== null && summary.latestMews.riskLevel !== 'low'
  const fluidAbnormal = summary.todayFluidBalance !== null && summary.todayFluidBalance.balanceAlert !== 'none'
  const net = summary.todayFluidBalance?.netBalanceMl
  const netLabel = fluidAbnormal && net !== undefined ? `${net >= 0 ? '+' : ''}${net} mL` : null
  const dedupedFlags = summary.watchFlags.filter((flag) => {
    if (showMewsAlert && flag.code.startsWith('mews-')) return false
    if (netLabel !== null && (flag.code === 'fluid-positive-overload' || flag.code === 'fluid-negative-deficit')) {
      return false
    }
    return true
  })
  const hasAny = showSpecialNursing || showMewsAlert || netLabel !== null || dedupedFlags.length > 0
  if (!hasAny) return null

  const visibleFlags = dedupedFlags.slice(0, 2)
  const overflowFlags = dedupedFlags.slice(2)

  return (
    <section
      aria-label={t('每日照料与监测摘要锚点', 'Daily care and monitoring anchor')}
      className="flex flex-wrap items-center gap-1.5"
    >
      {showSpecialNursing ? (
        <Badge variant="outline" className="border-destructive/40 bg-destructive/10 text-destructive">
          {nursingLevelLabel('special', locale)}
        </Badge>
      ) : null}
      {showMewsAlert && summary.latestMews ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onOpenMonitoring}
          className={cn('h-6 gap-1 rounded-md px-2 text-xs', mewsBadgeClass(summary.latestMews.riskLevel))}
        >
          <HeartPulseIcon aria-hidden="true" className="size-3" />
          <span className="tabular-nums">
            MEWS {summary.latestMews.total} · {mewsRiskLabel(summary.latestMews.riskLevel, locale)}
          </span>
        </Button>
      ) : null}
      {netLabel !== null ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onOpenMonitoring}
          className="h-6 gap-1 rounded-md border-warning/50 bg-warning/15 px-2 text-xs tabular-nums text-warning"
        >
          <DropletsIcon aria-hidden="true" className="size-3" />
          <span>{t(`24h 净平衡 ${netLabel}`, `24h Net ${netLabel}`)}</span>
        </Button>
      ) : null}
      {visibleFlags.map(flag => (
        <Button
          key={flag.code}
          type="button"
          variant="outline"
          size="xs"
          onClick={onOpenMonitoring}
          className={cn(
            'h-6 gap-1 rounded-md px-2 text-xs',
            flag.severity === 'critical'
              ? 'border-destructive/50 bg-destructive/15 text-destructive'
              : 'border-warning/50 bg-warning/15 text-warning',
          )}
        >
          <AlertTriangleIcon aria-hidden="true" className="size-3" />
          <span>{zh ? flag.labelZh : flag.labelEn}</span>
        </Button>
      ))}
      {overflowFlags.length > 0 ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onOpenMonitoring}
          title={overflowFlags.map(f => (zh ? f.labelZh : f.labelEn)).join(' · ')}
          className="h-6 rounded-md border-warning/45 bg-warning/10 px-2 text-xs tabular-nums text-warning"
        >
          {t(`+${overflowFlags.length} 项预警`, `+${overflowFlags.length} alerts`)}
        </Button>
      ) : null}
    </section>
  )
}

const DAY_MS = 24 * 3_600_000

function shiftShanghaiDay(businessDay: string, deltaDays: number): string {
  const baseMs = Date.parse(`${businessDay}T12:00:00+08:00`)
  if (Number.isNaN(baseMs)) return businessDay
  return new Date(baseMs + deltaDays * DAY_MS).toLocaleDateString('sv', { timeZone: 'Asia/Shanghai' })
}

function shanghaiDayStartMs(businessDay: string): number {
  return Date.parse(`${businessDay}T00:00:00+08:00`)
}

function shanghaiDayEndMs(businessDay: string): number {
  return Date.parse(`${businessDay}T23:59:59.999+08:00`)
}

function businessDayInRange(businessDay: string, range: readonly [string, string] | null): boolean {
  if (range === null) return true
  return businessDay >= range[0] && businessDay <= range[1]
}

function isoInRange(iso: string, range: readonly [string, string] | null): boolean {
  if (range === null) return true
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return true
  const day = new Date(ts).toLocaleDateString('sv', { timeZone: 'Asia/Shanghai' })
  return day >= range[0] && day <= range[1]
}

const FLUID_TRACK_DEF = MONITORING_TRACK_REGISTRY.find(def => def.id === 'fluid-io')!
const GLUCOSE_TRACK_DEF = MONITORING_TRACK_REGISTRY.find(def => def.id === 'poct-glucose')!

export function InpatientMonitoring({
  bundle,
  clinical,
  error,
  investigations,
  isPending,
  locale,
  onAskAi,
  onOpenStage,
  onRetry,
  printMeta,
  scope,
  session,
  virtualTime,
  write,
}: {
  bundle: InpatientMonitoringBundle | undefined
  clinical?: z.infer<typeof inpatientFullClinicalSchema> | undefined
  error: unknown
  investigations?: z.infer<typeof inpatientInvestigationsSchema> | undefined
  isPending: boolean
  locale: WorkspaceLocale
  onAskAi?: ((prompt: string) => void) | undefined
  onOpenStage?: ((stage: InpatientStage) => void) | undefined
  onRetry: () => void
  printMeta?: InpatientThreeTestPrintMeta | undefined
  scope?: readonly unknown[] | undefined
  session: SessionContext
  virtualTime?: string | undefined
  write: Write
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const role = session.actor.roleCode
  const isDoctor = role === 'inpatient-doctor'
  const canWrite = (role === 'ward-nurse' || isDoctor) && bundle !== undefined && !bundle.readOnly
  const trackOverrides = useMonitoringTrackPrefsStore(s => s.overrides)

  const [selectedRange, setSelectedRange] = useState<[string, string] | null | undefined>(undefined)
  const [vitalsView, setVitalsView] = useState<'chart' | 'three-test' | 'table'>('chart')
  const [fluidBalanceMode, setFluidBalanceMode] = useState<InpatientFluidBalanceMode>('natural-day')
  const [vitalDialogOpen, setVitalDialogOpen] = useState(false)
  const [fluidDialogOpen, setFluidDialogOpen] = useState(false)
  const [glucoseDialogOpen, setGlucoseDialogOpen] = useState(false)
  const [careDialogOpen, setCareDialogOpen] = useState(false)

  const nursingDayFluidBalances = useMemo(
    () => (
      bundle
        ? summarizeFluidBalancesByBoundary(bundle.fluidEntries, { boundaryHour: NURSING_DAY_BOUNDARY_HOUR })
        : []
    ),
    [bundle],
  )

  const rollingAnchorIso = useMemo(() => {
    if (virtualTime && !Number.isNaN(Date.parse(virtualTime))) return virtualTime
    const latestEntryIso = bundle?.fluidEntries.at(-1)?.recordedAt ?? bundle?.vitalSignsHistory.at(-1)?.recordedAt
    if (latestEntryIso) return latestEntryIso
    return bundle ? `${bundle.summary.todayBusinessDay}T12:00:00+08:00` : null
  }, [bundle, virtualTime])

  const rolling24hBalance = useMemo(() => {
    if (!bundle || !rollingAnchorIso) return null
    if (
      bundle.summary.rolling24hFluidBalance
      && (!virtualTime || Math.abs(Date.parse(bundle.summary.rolling24hFluidBalance.windowEnd) - Date.parse(rollingAnchorIso)) < 60_000)
    ) {
      return bundle.summary.rolling24hFluidBalance
    }
    return summarizeRolling24hFluidBalance(bundle.fluidEntries, rollingAnchorIso)
  }, [bundle, rollingAnchorIso, virtualTime])

  const marExecutions = useMemo<InpatientMarSwimlaneItem[]>(() => {
    if (!clinical) return []
    const orderById = new Map(clinical.orders.map(order => [order.id, order]))
    return clinical.executions
      .filter(exec => exec.status !== 'cancelled')
      .flatMap((exec) => {
        const order = orderById.get(exec.orderId)
        if (!order || order.kind !== 'medication') return []
        return [{
          doseText: order.doseText,
          id: exec.id,
          label: order.display,
          occurredAt: exec.scheduledFor,
          status: exec.status,
        }]
      })
  }, [clinical])

  if (isPending && !bundle) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map(idx => <Skeleton key={idx} className="h-28 w-full rounded-lg" />)}
        </div>
        <Skeleton className="h-72 w-full rounded-lg" />
      </div>
    )
  }

  if (!bundle) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{error ? t('每日照料与监测读取失败', 'Failed to load daily care & monitoring') : t('暂无监测资料', 'No monitoring data')}</EmptyTitle>
          <EmptyDescription>
            {error ? t('请重试读取本次住院的体征趋势、出入量与护理交班。', 'Please retry loading vitals, fluid balance, and handover notes.') : t('完成入科安床后将自动建立每日监测记录。', 'Monitoring records become available once admitted.')}
          </EmptyDescription>
        </EmptyHeader>
        {error ? <Button type="button" variant="outline" size="sm" onClick={onRetry}>{t('重试读取', 'Retry')}</Button> : null}
      </Empty>
    )
  }

  const { summary } = bundle

  const virtualDay = virtualTime && !Number.isNaN(Date.parse(virtualTime))
    ? new Date(Date.parse(virtualTime)).toLocaleDateString('sv', { timeZone: 'Asia/Shanghai' })
    : undefined
  const latestDataDay = bundle.businessDays.at(-1) ?? summary.todayBusinessDay
  const anchorDay = virtualDay && virtualDay > latestDataDay ? virtualDay : latestDataDay
  const earliestDay = bundle.businessDays[0] ?? anchorDay
  const sevenDayStart = shiftShanghaiDay(anchorDay, -6)
  const defaultRange: [string, string] = [
    earliestDay > sevenDayStart ? earliestDay : sevenDayStart,
    anchorDay,
  ]
  const effectiveRange = selectedRange === undefined ? defaultRange : selectedRange
  const singleFocusedDay = effectiveRange !== null && effectiveRange[0] === effectiveRange[1]
    ? effectiveRange[0]
    : null

  const windowBounds = effectiveRange === null
    ? { maxTs: undefined as number | undefined, minTs: undefined as number | undefined }
    : {
        maxTs: shanghaiDayEndMs(effectiveRange[1]),
        minTs: shanghaiDayStartMs(effectiveRange[0]),
      }

  const datePresets: readonly DateRangePickerPreset[] = [
    { label: t('今日', 'Today'), value: [anchorDay, anchorDay] },
    { label: t('近 3 天', '3 days'), value: [shiftShanghaiDay(anchorDay, -2), anchorDay] },
    { label: t('近 7 天', '7 days'), value: [sevenDayStart, anchorDay] },
    { label: t('全部住院日', 'Full stay'), value: null },
  ]

  const activeModeDailyBalances = fluidBalanceMode === 'nursing-day-07'
    ? nursingDayFluidBalances
    : bundle.dailyFluidBalances

  const filteredVitals = bundle.vitalSignsHistory.filter(item => businessDayInRange(item.businessDay, effectiveRange))
  const filteredFluids = fluidBalanceMode === 'rolling-24h' && rolling24hBalance !== null
    ? bundle.fluidEntries.filter((item) => {
        const ts = Date.parse(item.recordedAt)
        return !Number.isNaN(ts)
          && ts >= Date.parse(rolling24hBalance.windowStart)
          && ts <= Date.parse(rolling24hBalance.windowEnd)
      })
    : fluidBalanceMode === 'nursing-day-07'
      ? bundle.fluidEntries.filter(item => businessDayInRange(resolveShanghaiFluidStatDay(item.recordedAt, NURSING_DAY_BOUNDARY_HOUR), effectiveRange))
      : bundle.fluidEntries.filter(item => businessDayInRange(item.businessDay, effectiveRange))
  const filteredFluidBalances = activeModeDailyBalances.filter(item => businessDayInRange(item.businessDay, effectiveRange))
  const filteredGlucose = bundle.glucoseReadings.filter(item => businessDayInRange(item.businessDay, effectiveRange))
  const filteredCare = bundle.dailyCareEntries
    .filter(item => businessDayInRange(item.businessDay, effectiveRange))
    .slice()
    .reverse()
  const filteredEvents = bundle.clinicalEvents.filter(ev => businessDayInRange(ev.businessDay, effectiveRange))
  const filteredMarExecutions = marExecutions.filter(m => isoInRange(m.occurredAt, effectiveRange))

  const fluidChartInMultiTrack = vitalsView === 'chart'
    && filteredVitals.length > 0
    && resolveTrackVisible(FLUID_TRACK_DEF, filteredFluidBalances.length > 0, trackOverrides)
  const glucoseChartInMultiTrack = vitalsView === 'chart'
    && filteredVitals.length > 0
    && resolveTrackVisible(GLUCOSE_TRACK_DEF, filteredGlucose.length > 0, trackOverrides)

  const activeDailyFluidBalance = singleFocusedDay !== null
    ? activeModeDailyBalances.find(item => item.businessDay === singleFocusedDay) ?? null
    : filteredFluidBalances.at(-1) ?? (fluidBalanceMode === 'nursing-day-07' ? nursingDayFluidBalances.at(-1) ?? null : summary.todayFluidBalance)

  const activeFluidBalance = fluidBalanceMode === 'rolling-24h'
    ? (rolling24hBalance && rolling24hBalance.entryCount > 0 ? rolling24hBalance : null)
    : activeDailyFluidBalance
  const activeFluidBadgeLabel = fluidBalanceMode === 'rolling-24h'
    ? t('滚动 24h', 'Rolling 24h')
    : activeDailyFluidBalance
      ? (fluidBalanceMode === 'nursing-day-07'
          ? `${formatShortShanghaiDay(activeDailyFluidBalance.businessDay)} 07–07`
          : formatShortShanghaiDay(activeDailyFluidBalance.businessDay))
      : null
  const fluidModeDescription = fluidBalanceMode === 'nursing-day-07'
    ? t('三甲护理统计日口径：每日 07:00–次日 07:00（北京时间），早交班与三测单同口径汇总', 'Tertiary nursing-day cutoff: 07:00–next day 07:00 (UTC+8)')
    : fluidBalanceMode === 'rolling-24h' && rolling24hBalance
      ? t(
          `滚动 24h 实时窗口：${formatShanghaiMinute(rolling24hBalance.windowStart).slice(5)} 至 ${formatShanghaiMinute(rolling24hBalance.windowEnd).slice(5)}（北京时间）`,
          `Rolling 24h window: ${formatShanghaiMinute(rolling24hBalance.windowStart).slice(5)} – ${formatShanghaiMinute(rolling24hBalance.windowEnd).slice(5)} (UTC+8)`,
        )
      : t('自然日口径：每日 00:00–24:00（北京时间），与床日费及自然日三测单列一致', 'Natural day cutoff: 00:00–24:00 (UTC+8), aligned with daily bed fees')

  const glucoseGridDay = singleFocusedDay
    ?? filteredGlucose.at(-1)?.businessDay
    ?? summary.latestGlucose?.businessDay
    ?? summary.todayBusinessDay
  const glucoseBySlot = new Map(
    bundle.glucoseReadings
      .filter(item => item.businessDay === glucoseGridDay)
      .map(item => [item.slot, item] as const),
  )

  const latestPuncture = summary.currentPunctureSite
  const punctureState = latestPuncture ? punctureSiteAlertState(latestPuncture) : null
  const baselineVital = bundle.vitalSignsHistory[0]
  const hrDelta = summary.latestVital && baselineVital && bundle.vitalSignsHistory.length > 1
    ? Math.round(summary.latestVital.pulseBpm - baselineVital.pulseBpm)
    : null
  const spo2Delta = summary.latestVital && baselineVital && bundle.vitalSignsHistory.length > 1
    ? Math.round(summary.latestVital.oxygenSaturationPct - baselineVital.oxygenSaturationPct)
    : null

  const quickAcknowledgeEscalation = (sourceSbar: string) => {
    if (!canWrite || write.blocked) return
    const briefSource = sourceSbar.slice(0, 120)
    write.mutation.mutate({
      input: {
        admissionId: bundle.admissionId,
        encounterVersion: bundle.encounterVersion,
        entryKind: 'doctor-round',
        escalateToDoctor: false,
        sbarSummary: zh
          ? `管床医生查房已阅并回应护理交班提醒（原摘要：${briefSource}${sourceSbar.length > 120 ? '…' : ''}），已结合最新生命体征、MEWS 评分及出入量评估后续诊疗方案。`
          : `Attending physician reviewed and acknowledged nursing escalation (${briefSource}${sourceSbar.length > 120 ? '…' : ''}); care plan updated with latest vitals, MEWS, and fluid balance.`,
      },
      operation: 'inpatient.daily-care.record',
    })
  }

  return (
    <div className="@container/monitoring space-y-4">
      {/* Top toolbar: Shared DateRangePickerField + Quick recording actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">{t('监测日期', 'Dates')}</span>
          <DateRangePickerField
            clearAriaLabel={t('查看全部住院日', 'Show full stay')}
            data-testid="monitoring-date-range"
            endAriaLabel={t('结束日期', 'End date')}
            endPlaceholder={t('全部住院日', 'Full stay')}
            hint={t('点选起止日期；连点同一日查看单日', 'Pick start & end; click same day twice for a single day')}
            locale={locale}
            max={anchorDay}
            presets={datePresets}
            startAriaLabel={t('开始日期', 'Start date')}
            startPlaceholder={t('全部住院日', 'Full stay')}
            timeZone="Asia/Shanghai"
            today={anchorDay}
            triggerAriaLabel={t('打开监测日期日历', 'Open monitoring calendar')}
            value={effectiveRange}
            onValueChange={setSelectedRange}
          />
        </div>

        {canWrite ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" size="sm" variant="outline" disabled={write.blocked} onClick={() => setVitalDialogOpen(true)}>
              <PlusIcon aria-hidden="true" data-icon="inline-start" />
              {t('录体征', 'Vitals')}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={write.blocked} onClick={() => setFluidDialogOpen(true)}>
              <PlusIcon aria-hidden="true" data-icon="inline-start" />
              {t('出入量', 'Fluid I/O')}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={write.blocked} onClick={() => setGlucoseDialogOpen(true)}>
              <PlusIcon aria-hidden="true" data-icon="inline-start" />
              {t('血糖', 'Glucose')}
            </Button>
            <Button type="button" size="sm" disabled={write.blocked} onClick={() => setCareDialogOpen(true)}>
              <PlusIcon aria-hidden="true" data-icon="inline-start" />
              {isDoctor ? t('查房/照料', 'Round / care') : t('照料/交班', 'Care / SBAR')}
            </Button>
          </div>
        ) : (
          <Badge variant="outline" className="text-xs text-muted-foreground">
            {t('只读查阅（患者已离床或病案已归档）', 'Read-only (patient departed or record archived)')}
          </Badge>
        )}
      </div>

      {/* Watch Flags Strip (when any active clinical alerts exist) */}
      {summary.watchFlags.length > 0 ? (
        <section
          aria-label={t('床旁重点关注提示', 'Bedside clinical watch flags')}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
        >
          <span className="inline-flex items-center gap-1 font-semibold text-warning">
            <ShieldAlertIcon aria-hidden="true" className="size-3.5" />
            {t('床旁关注：', 'Watch flags:')}
          </span>
          {summary.watchFlags.map(flag => (
            <Badge
              key={flag.code}
              variant="outline"
              className={cn(
                flag.severity === 'critical'
                  ? 'border-destructive/50 bg-destructive/15 text-destructive'
                  : 'border-warning/50 bg-background text-warning',
              )}
            >
              {zh ? flag.labelZh : flag.labelEn}
            </Badge>
          ))}
        </section>
      ) : null}

      {/* Row 1: 4-Card Rounding Overview (container-responsive so open Copilot never crams 4 narrow columns) */}
      <section aria-label={t('查房监测核心概览', 'Rounding overview')} className="grid grid-cols-1 gap-3 @min-[520px]/monitoring:grid-cols-2 @min-[920px]/monitoring:grid-cols-4">
        {/* Card 1: Latest Vitals + MEWS */}
        <Card className="gap-2 py-3">
          <CardHeader className="px-3.5 pb-0">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <HeartPulseIcon aria-hidden="true" className="size-3.5 text-destructive" />
                {t('最新生命体征 · MEWS', 'Latest vitals · MEWS')}
              </CardTitle>
              {summary.latestMews ? (
                <Badge variant="outline" className={mewsBadgeClass(summary.latestMews.riskLevel)}>
                  MEWS {summary.latestMews.total}
                </Badge>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="px-3.5 pt-1 text-xs">
            {summary.latestVital ? (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                  <span className="text-base font-semibold tabular-nums text-foreground">
                    {summary.latestVital.bloodPressure.systolicMmHg}/{summary.latestVital.bloodPressure.diastolicMmHg}
                    <span className="ml-0.5 text-[11px] font-normal text-muted-foreground">mmHg</span>
                  </span>
                  <span className={cn('text-sm font-semibold tabular-nums', (summary.latestVital.pulseBpm < 55 || summary.latestVital.pulseBpm >= 110) && 'text-warning')}>
                    HR {summary.latestVital.pulseBpm}
                    {hrDelta !== null && hrDelta !== 0 ? (
                      <span className="ml-1 text-[11px] font-medium">
                        ({hrDelta > 0 ? `↑+${hrDelta}` : `↓${hrDelta}`})
                      </span>
                    ) : null}
                  </span>
                </div>
                <p className="tabular-nums text-muted-foreground">
                  T {summary.latestVital.temperatureC.toFixed(1)}°C · RR {summary.latestVital.respirationBpm} · SpO2 {summary.latestVital.oxygenSaturationPct}%
                  {spo2Delta !== null && spo2Delta !== 0 ? ` (${spo2Delta > 0 ? `↑+${spo2Delta}` : `↓${spo2Delta}`}%)` : ''}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">
                    {formatShanghaiMinute(summary.latestVital.recordedAt).slice(5)} · {zh ? summary.latestMews?.actionZh : summary.latestMews?.actionEn}
                  </span>
                  {onAskAi && (summary.latestVital.pulseBpm < 55 || summary.latestVital.pulseBpm >= 110 || summary.latestVital.oxygenSaturationPct < 94 || (summary.latestMews?.total ?? 0) >= 3) ? (
                    <Button
                      className="h-5 gap-1 rounded-full border-info/40 bg-info/10 px-2 text-[10px] text-info hover:bg-info/20"
                      size="xs"
                      type="button"
                      variant="outline"
                      onClick={() => onAskAi(
                        t(
                          `请结合当前生命体征（BP ${summary.latestVital!.bloodPressure.systolicMmHg}/${summary.latestVital!.bloodPressure.diastolicMmHg}、HR ${summary.latestVital!.pulseBpm}、RR ${summary.latestVital!.respirationBpm}、SpO2 ${summary.latestVital!.oxygenSaturationPct}%、MEWS ${summary.latestMews?.total ?? 0}）进行异常归因并给出查房处置建议。`,
                          `Explain the cause of current abnormal vitals (BP ${summary.latestVital!.bloodPressure.systolicMmHg}/${summary.latestVital!.bloodPressure.diastolicMmHg}, HR ${summary.latestVital!.pulseBpm}, RR ${summary.latestVital!.respirationBpm}, SpO2 ${summary.latestVital!.oxygenSaturationPct}%, MEWS ${summary.latestMews?.total ?? 0}) and suggest actions.`,
                        ),
                      )}
                    >
                      <SparklesIcon aria-hidden="true" className="size-2.5" />
                      <span>{t('AI 归因', 'AI cause')}</span>
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="text-muted-foreground">{t('尚无生命体征记录', 'No vitals recorded yet')}</p>
            )}
          </CardContent>
        </Card>

        {/* Card 2: 24h Fluid I/O Balance */}
        <Card className="gap-2 py-3">
          <CardHeader className="px-3.5 pb-0">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <DropletsIcon aria-hidden="true" className="size-3.5 text-info" />
                {t('24h 出入量平衡', '24h fluid balance')}
              </CardTitle>
              {activeFluidBadgeLabel ? (
                <Badge variant="outline" className="tabular-nums" data-testid="fluid-kpi-mode-badge">
                  {activeFluidBadgeLabel}
                </Badge>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="px-3.5 pt-1 text-xs">
            {activeFluidBalance ? (
              <div className="space-y-1.5">
                <p className="text-base font-semibold tabular-nums text-foreground">
                  {t('净平衡 ', 'Net ')}
                  {activeFluidBalance.netBalanceMl >= 0 ? '+' : ''}
                  {activeFluidBalance.netBalanceMl} mL
                </p>
                <p className="tabular-nums text-muted-foreground">
                  {t('入量', 'In')} {activeFluidBalance.totalIntakeMl} mL · {t('出量', 'Out')} {activeFluidBalance.totalOutputMl} mL
                </p>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate tabular-nums">
                    {t('尿量', 'Urine')} {activeFluidBalance.urineMl} mL · {t('输液', 'IV')} {activeFluidBalance.ivInfusionMl} mL
                  </span>
                  {onAskAi && (activeFluidBalance.oliguriaAlert || activeFluidBalance.balanceAlert !== 'none') ? (
                    <Button
                      className="h-5 gap-1 rounded-full border-info/40 bg-info/10 px-2 text-[10px] text-info hover:bg-info/20"
                      size="xs"
                      type="button"
                      variant="outline"
                      onClick={() => onAskAi(
                        t(
                          `请结合当前 24h 出入量异常（总入量 ${activeFluidBalance.totalIntakeMl} mL、总出量 ${activeFluidBalance.totalOutputMl} mL、尿量 ${activeFluidBalance.urineMl} mL、净平衡 ${activeFluidBalance.netBalanceMl >= 0 ? '+' : ''}${activeFluidBalance.netBalanceMl} mL）与在院体征、心肾功能进行原因归因并给出限液/利尿核查建议。`,
                          `Explain the cause of abnormal 24h fluid balance (in ${activeFluidBalance.totalIntakeMl} mL, out ${activeFluidBalance.totalOutputMl} mL, urine ${activeFluidBalance.urineMl} mL, net ${activeFluidBalance.netBalanceMl >= 0 ? '+' : ''}${activeFluidBalance.netBalanceMl} mL) and suggest management.`,
                        ),
                      )}
                    >
                      <SparklesIcon aria-hidden="true" className="size-2.5" />
                      <span>{t('AI 归因', 'AI cause')}</span>
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="text-muted-foreground">{t('当前日尚无出入量登记', 'No fluid entries for this day')}</p>
            )}
          </CardContent>
        </Card>

        {/* Card 3: POCT Bedside Glucose */}
        <Card className="gap-2 py-3">
          <CardHeader className="px-3.5 pb-0">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <ActivityIcon aria-hidden="true" className="size-3.5 text-primary" />
                {t('床旁血糖 (POCT)', 'Bedside glucose (POCT)')}
              </CardTitle>
              {summary.latestGlucose ? (
                <Badge variant="outline" className={glucoseFlagClass(summary.latestGlucose.flag)}>
                  {glucoseFlagLabel(summary.latestGlucose.flag, locale)}
                </Badge>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="px-3.5 pt-1 text-xs">
            {summary.latestGlucose ? (
              <div className="space-y-1.5">
                <p className="text-base font-semibold tabular-nums text-foreground">
                  {summary.latestGlucose.valueMmolL.toFixed(1)}
                  <span className="ml-1 text-[11px] font-normal text-muted-foreground">mmol/L</span>
                </p>
                <p className="text-muted-foreground">
                  {glucoseSlotLabel(summary.latestGlucose.slot, locale)} · {formatShanghaiMinute(summary.latestGlucose.recordedAt).slice(5)}
                </p>
                <p className="tabular-nums text-[11px] text-muted-foreground">
                  {summary.todayGlucoseMinMmolL !== null && summary.todayGlucoseMaxMmolL !== null
                    ? t(
                        `当日区间 ${summary.todayGlucoseMinMmolL.toFixed(1)}–${summary.todayGlucoseMaxMmolL.toFixed(1)} mmol/L`,
                        `Range ${summary.todayGlucoseMinMmolL.toFixed(1)}–${summary.todayGlucoseMaxMmolL.toFixed(1)} mmol/L`,
                      )
                    : t('目标范围 3.9–10.0 mmol/L', 'Target 3.9–10.0 mmol/L')}
                </p>
              </div>
            ) : (
              <p className="text-muted-foreground">{t('尚无指尖血糖记录', 'No POCT glucose recorded')}</p>
            )}
          </CardContent>
        </Card>

        {/* Card 4: Daily Care & Access Site */}
        <Card className="gap-2 py-3">
          <CardHeader className="px-3.5 pb-0">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <ClipboardCheckIcon aria-hidden="true" className="size-3.5 text-success" />
                {t('每日照料 · 穿刺/管路', 'Daily care · Access site')}
              </CardTitle>
              {summary.currentNursingLevel ? (
                <Badge variant="outline" className="border-info/40 bg-info/10 text-info">
                  {nursingLevelLabel(summary.currentNursingLevel, locale)}
                </Badge>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="px-3.5 pt-1 text-xs">
            {summary.latestCareEntry ? (
              <div className="space-y-1.5">
                <p className="font-medium text-foreground">
                  {[
                    summary.currentDietStatus ? dietStatusLabel(summary.currentDietStatus, locale) : null,
                    summary.currentActivityLevel ? activityLevelLabel(summary.currentActivityLevel, locale) : null,
                  ].filter(Boolean).join(' · ') || t('常规护理照料中', 'Routine daily care')}
                </p>
                <p className="text-muted-foreground">
                  {summary.currentSkinStatus ? skinStatusLabel(summary.currentSkinStatus, locale) : t('皮肤状态待评估', 'Skin pending')}
                </p>
                {latestPuncture ? (
                  <p className={cn(
                    'truncate text-[11px] font-medium',
                    punctureState === 'critical'
                      ? 'text-destructive'
                      : punctureState === 'warning'
                        ? 'text-warning'
                        : 'text-success',
                  )}>
                    {latestPuncture.siteLabel}：{punctureBleedingLabel(latestPuncture.bleedingOrHematoma, locale)} · {puncturePulseLabel(latestPuncture.distalPulse, locale)}
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {t(`交班/照料记录 ${bundle.dailyCareEntries.length} 条`, `${bundle.dailyCareEntries.length} care entries`)}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-muted-foreground">{t('尚无护理照料记录', 'No daily care recorded yet')}</p>
            )}
          </CardContent>
        </Card>
      </section>

      {/* Row 2: Temperature / Vital Signs Trend Sheet (Chart / Table switcher) */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
          <div>
            <CardTitle className="text-sm">{t('体温单与生命体征趋势', 'Temperature sheet & vital signs trend')}</CardTitle>
            <CardDescription className="text-xs">
              {t('自动串联多班次体征测量、MEWS 预警分值与围术期临床事件标记', 'Tracks multi-shift vitals, MEWS early warning scores, and procedure markers')}
            </CardDescription>
          </div>
          <ToggleGroup
            aria-label={t('切换体征趋势图、标准三测单或表格视图', 'Switch vitals chart, 3-test sheet, or table view')}
            data-view-switch=""
            variant="outline"
            size="sm"
            value={[vitalsView]}
            onValueChange={(vals) => {
              const first = vals[0]
              if (first === 'chart' || first === 'three-test' || first === 'table') setVitalsView(first)
            }}
          >
            <ToggleGroupItem value="chart">{t('多轨趋势图', 'Multi-track')}</ToggleGroupItem>
            <ToggleGroupItem value="three-test">{t('标准三测单', '3-test sheet')}</ToggleGroupItem>
            <ToggleGroupItem value="table">{t('分班表格', 'Shift table')}</ToggleGroupItem>
          </ToggleGroup>
        </CardHeader>
        <CardContent>
          {vitalsView === 'chart' ? (
            <Suspense fallback={<Skeleton className="h-64 w-full" />}>
              <InpatientMonitoringChart
                dailyFluidBalances={filteredFluidBalances}
                events={filteredEvents}
                glucoseReadings={filteredGlucose}
                investigations={investigations}
                locale={locale}
                marExecutions={filteredMarExecutions}
                onAskAi={onAskAi}
                vitals={filteredVitals}
                windowBounds={{
                  ...(windowBounds.maxTs === undefined ? {} : { maxTs: windowBounds.maxTs }),
                  ...(windowBounds.minTs === undefined ? {} : { minTs: windowBounds.minTs }),
                }}
              />
            </Suspense>
          ) : vitalsView === 'three-test' ? (
            <Suspense fallback={<Skeleton className="h-64 w-full" />}>
              <InpatientThreeTestSheet
                businessDays={bundle.businessDays}
                dailyFluidBalances={activeModeDailyBalances}
                fluidBoundaryLabel={fluidBalanceMode === 'nursing-day-07' ? '07–07' : undefined}
                locale={locale}
                printMeta={printMeta}
                vitals={bundle.vitalSignsHistory}
              />
            </Suspense>
          ) : filteredVitals.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              {t('当前筛选日尚无体征记录。', 'No vital sign entries for this day.')}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('测量时间', 'Time')}</TableHead>
                    <TableHead>{t('班次', 'Shift')}</TableHead>
                    <TableHead>{t('体温', 'Temp')}</TableHead>
                    <TableHead>{t('心率', 'HR')}</TableHead>
                    <TableHead>{t('呼吸', 'RR')}</TableHead>
                    <TableHead>{t('血压', 'BP')}</TableHead>
                    <TableHead>SpO2</TableHead>
                    <TableHead>{t('意识', 'AVPU')}</TableHead>
                    <TableHead>MEWS</TableHead>
                    <TableHead>{t('记录人 / 备注', 'Recorder / Note')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredVitals.slice().reverse().map(item => (
                    <TableRow key={item.revision}>
                      <TableCell className="whitespace-nowrap tabular-nums">{formatShanghaiMinute(item.recordedAt).slice(5)}</TableCell>
                      <TableCell>{shiftLabel(item.shiftCode, locale)}</TableCell>
                      <TableCell className="tabular-nums">{item.temperatureC.toFixed(1)}°C</TableCell>
                      <TableCell className={cn('tabular-nums font-medium', (item.pulseBpm < 55 || item.pulseBpm >= 110) && 'text-warning')}>
                        {item.pulseBpm}
                      </TableCell>
                      <TableCell className="tabular-nums">{item.respirationBpm}</TableCell>
                      <TableCell className="whitespace-nowrap tabular-nums">
                        {item.bloodPressure.systolicMmHg}/{item.bloodPressure.diastolicMmHg}
                      </TableCell>
                      <TableCell className="tabular-nums">{item.oxygenSaturationPct}%</TableCell>
                      <TableCell>{consciousnessLabel(item.consciousness, locale)}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={mewsBadgeClass(item.mews.riskLevel)}>
                          {item.mews.total}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-[220px] truncate text-xs text-muted-foreground" title={item.note}>
                        {item.recordedByDisplay ?? item.recordedBy}{item.note ? ` · ${item.note}` : ''}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Row 3: 24h Fluid I/O & POCT Bedside Glucose */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Fluid I/O Card */}
        <Card data-testid="inpatient-fluid-io-card">
          <CardHeader className="flex flex-col gap-2 pb-3">
            <div className="flex flex-row flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-sm">{t('24h 出入量明细与日汇总', '24h fluid intake & output')}</CardTitle>
                <CardDescription className="text-xs">
                  {fluidModeDescription}
                </CardDescription>
              </div>
              {canWrite ? (
                <Button type="button" size="xs" variant="outline" disabled={write.blocked} onClick={() => setFluidDialogOpen(true)}>
                  <PlusIcon aria-hidden="true" data-icon="inline-start" />
                  {t('新增', 'Add')}
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ToggleGroup
                aria-label={t('切换出入量统计口径', 'Switch fluid balance statistical cutoff')}
                data-testid="fluid-balance-mode-switch"
                data-view-switch=""
                size="sm"
                value={[fluidBalanceMode]}
                variant="outline"
                onValueChange={(vals) => {
                  const first = vals[0]
                  if (first === 'natural-day' || first === 'nursing-day-07' || first === 'rolling-24h') {
                    setFluidBalanceMode(first)
                  }
                }}
              >
                <ToggleGroupItem value="natural-day">{t('自然日 00–24', 'Day 00–24')}</ToggleGroupItem>
                <ToggleGroupItem value="nursing-day-07">{t('护理日 07–07', 'Nursing 07–07')}</ToggleGroupItem>
                <ToggleGroupItem value="rolling-24h">{t('滚动 24h', 'Rolling 24h')}</ToggleGroupItem>
              </ToggleGroup>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {fluidBalanceMode === 'rolling-24h' && rolling24hBalance ? (
              <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-xs" data-testid="fluid-rolling-24h-panel">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium tabular-nums text-foreground">
                    {t('滚动 24h 累计', 'Rolling 24h total')} · {formatShanghaiMinute(rolling24hBalance.windowStart).slice(5)} → {formatShanghaiMinute(rolling24hBalance.windowEnd).slice(5)}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {rolling24hBalance.oliguriaAlert ? (
                      <Badge variant="outline" className="border-warning/50 bg-warning/10 text-warning">
                        {t(`少尿 ${rolling24hBalance.urineMl} mL`, `Oliguria ${rolling24hBalance.urineMl} mL`)}
                      </Badge>
                    ) : null}
                    <span className={cn(
                      'font-semibold tabular-nums',
                      rolling24hBalance.balanceAlert !== 'none' ? 'text-warning' : 'text-foreground',
                    )}>
                      {t('净平衡', 'Net')} {rolling24hBalance.netBalanceMl >= 0 ? '+' : ''}{rolling24hBalance.netBalanceMl} mL
                    </span>
                  </div>
                </div>
                <p className="tabular-nums text-muted-foreground">
                  {t('总入量', 'Intake')} {rolling24hBalance.totalIntakeMl} mL（{t('经口', 'Oral')} {rolling24hBalance.oralMl} / {t('输液', 'IV')} {rolling24hBalance.ivInfusionMl}）· {t('总出量', 'Output')} {rolling24hBalance.totalOutputMl} mL（{t('尿量', 'Urine')} {rolling24hBalance.urineMl}）
                </p>
                <div className="grid grid-cols-3 gap-2 pt-1">
                  {([
                    ['day', t('白班 08–16', 'Day 08–16')],
                    ['evening', t('晚班 16–24', 'Evening 16–24')],
                    ['night', t('夜班 00–08', 'Night 00–08')],
                  ] as const).map(([shiftKey, label]) => {
                    const bucket = rolling24hBalance.byShift[shiftKey]
                    return (
                      <div key={shiftKey} className="rounded border bg-background/80 p-2" data-testid={`fluid-rolling-shift-${shiftKey}`}>
                        <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
                        <p className="mt-0.5 font-semibold tabular-nums text-foreground">
                          {t('净', 'Net')} {bucket.netBalanceMl >= 0 ? '+' : ''}{bucket.netBalanceMl} mL
                        </p>
                        <p className="text-[11px] tabular-nums text-muted-foreground">
                          {t('入', 'In')} {bucket.intakeMl} / {t('出', 'Out')} {bucket.outputMl}
                        </p>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : (
              <>
                {fluidChartInMultiTrack ? (
                  <p className="rounded-md border border-dashed bg-muted/20 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    {t('24h 出入量与净平衡趋势曲线已同步至上方多轨监护区，可在「轨道显示」中随时开关。', '24h fluid trend is synced in the multi-track board above (toggleable via Tracks).')}
                  </p>
                ) : (
                  <Suspense fallback={<Skeleton className="h-36 w-full" />}>
                    <InpatientFluidIoChart balances={filteredFluidBalances} locale={locale} />
                  </Suspense>
                )}
                {filteredFluidBalances.length > 0 ? (
                  <div className="grid gap-2 sm:grid-cols-2" data-testid="fluid-daily-summary-grid">
                    {filteredFluidBalances.slice(-2).map(bal => (
                      <div key={bal.businessDay} className="rounded-md border bg-muted/20 p-2.5 text-xs">
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-medium tabular-nums">
                            {formatShortShanghaiDay(bal.businessDay)}
                            {fluidBalanceMode === 'nursing-day-07' ? (
                              <span className="ml-1 text-[10px] font-normal text-muted-foreground">07:00–次日07:00</span>
                            ) : null}
                          </span>
                          <span className={cn(
                            'font-semibold tabular-nums',
                            bal.balanceAlert !== 'none' ? 'text-warning' : 'text-foreground',
                          )}>
                            {t('净', 'Net')} {bal.netBalanceMl >= 0 ? '+' : ''}{bal.netBalanceMl} mL
                          </span>
                        </div>
                        <p className="mt-1 tabular-nums text-muted-foreground">
                          {t('入', 'In')} {bal.totalIntakeMl} · {t('出', 'Out')} {bal.totalOutputMl} · {t('尿', 'Urine')} {bal.urineMl} mL
                        </p>
                      </div>
                    ))}
                  </div>
                ) : null}
              </>
            )}

            {filteredFluids.length === 0 ? (
              <p className="py-3 text-center text-xs text-muted-foreground">
                {fluidBalanceMode === 'rolling-24h'
                  ? t('近 24 小时滚动窗口内暂无出入量明细。', 'No fluid I/O records in the rolling 24h window.')
                  : t('当前时段暂无出入量明细。', 'No fluid I/O records in this range.')}
              </p>
            ) : (
              <ul className="divide-y rounded-md border text-xs">
                {filteredFluids.slice().reverse().map(entry => (
                  <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant="outline"
                        className={entry.direction === 'intake' ? 'border-info/40 bg-info/10 text-info' : 'border-primary/40 bg-primary/10 text-primary'}
                      >
                        {fluidDirectionLabel(entry.direction, locale)}
                      </Badge>
                      <Badge variant="outline" className="text-[10px] text-muted-foreground">
                        {shiftLabel(entry.shiftCode, locale)}
                      </Badge>
                      <span className="font-medium">{fluidCategoryLabel(entry.category, locale)}</span>
                      <span className="font-semibold tabular-nums">
                        {entry.direction === 'intake' ? '+' : '-'}{entry.volumeMl} mL
                      </span>
                    </div>
                    <div className="text-right text-muted-foreground">
                      <span className="tabular-nums">{formatShanghaiMinute(entry.recordedAt).slice(5)}</span>
                      <span> · {entry.recordedByDisplay}</span>
                    </div>
                    {entry.note ? (
                      <p className="w-full text-[11px] text-muted-foreground">{entry.note}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* POCT Bedside Glucose Card */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
            <div>
              <CardTitle className="text-sm">{t('床旁指尖血糖监测 (POCT)', 'Bedside POCT glucose')}</CardTitle>
              <CardDescription className="text-xs">
                {t(`8 时段速览（${formatShortShanghaiDay(glucoseGridDay)}）与近期测量流水`, `8-slot grid (${formatShortShanghaiDay(glucoseGridDay)}) & recent readings`)}
              </CardDescription>
            </div>
            {canWrite ? (
              <Button type="button" size="xs" variant="outline" disabled={write.blocked} onClick={() => setGlucoseDialogOpen(true)}>
                <PlusIcon aria-hidden="true" data-icon="inline-start" />
                {t('新增', 'Add')}
              </Button>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-3">
            {glucoseChartInMultiTrack ? (
              <p className="rounded-md border border-dashed bg-muted/20 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                {t('床旁血糖趋势曲线已同步至上方多轨监护区，下方保留 8 时段速览与测量流水。', 'POCT glucose curve is synced in the multi-track board above; 8-slot grid & logs below.')}
              </p>
            ) : (
              <Suspense fallback={<Skeleton className="h-36 w-full" />}>
                <InpatientGlucoseChart locale={locale} readings={filteredGlucose} />
              </Suspense>
            )}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {GLUCOSE_SLOTS.map((slot) => {
                const reading = glucoseBySlot.get(slot)
                return (
                  <div
                    key={slot}
                    className={cn(
                      'rounded-md border p-2 text-xs',
                      reading ? 'bg-background' : 'border-dashed bg-muted/15 text-muted-foreground',
                    )}
                  >
                    <p className="truncate text-[11px] text-muted-foreground">{glucoseSlotLabel(slot, locale)}</p>
                    {reading ? (
                      <div className="mt-1 flex items-baseline justify-between gap-1">
                        <span className="text-sm font-semibold tabular-nums">{reading.valueMmolL.toFixed(1)}</span>
                        <span className={cn(
                          'text-[10px] font-medium',
                          reading.flag === 'normal'
                            ? 'text-success'
                            : reading.flag === 'critical-low' || reading.flag === 'critical-high'
                              ? 'text-destructive'
                              : 'text-warning',
                        )}>
                          {glucoseFlagLabel(reading.flag, locale)}
                        </span>
                      </div>
                    ) : (
                      <p className="mt-1 text-xs tabular-nums">—</p>
                    )}
                  </div>
                )
              })}
            </div>

            {filteredGlucose.length === 0 ? (
              <p className="py-2 text-center text-xs text-muted-foreground">
                {t('当前时段暂无指尖血糖流水。', 'No glucose readings in this range.')}
              </p>
            ) : (
              <ul className="divide-y rounded-md border text-xs">
                {filteredGlucose.slice().reverse().map(reading => (
                  <li key={reading.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{glucoseSlotLabel(reading.slot, locale)}</span>
                      <span className="font-semibold tabular-nums">{reading.valueMmolL.toFixed(1)} mmol/L</span>
                      <Badge variant="outline" className={glucoseFlagClass(reading.flag)}>
                        {glucoseFlagLabel(reading.flag, locale)}
                      </Badge>
                    </div>
                    <span className="tabular-nums text-muted-foreground">
                      {formatShanghaiMinute(reading.recordedAt).slice(5)} · {reading.recordedByDisplay}
                    </span>
                    {reading.note ? (
                      <p className="w-full text-[11px] text-muted-foreground">{reading.note}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Row 3b: Key Labs Micro-Gauges, ECG/TTE/CAG Conclusions & Promoted 6 Clinical Risk Scores */}
      {scope ? (
        <InpatientMonitoringSpecialtySection
          admissionId={bundle.admissionId}
          investigations={investigations}
          locale={locale}
          onAskAi={onAskAi}
          onOpenStage={onOpenStage}
          scope={scope}
        />
      ) : null}

      {/* Row 4: Daily Care Status + SBAR Shift Rounds / Handover Feed */}
      <div className="grid gap-4 lg:grid-cols-5">
        {/* Left: Structured Daily Care & Puncture Site */}
        <Card className="lg:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">{t('当前每日照料与管路状态', 'Current daily care & access status')}</CardTitle>
            <CardDescription className="text-xs">
              {t('汇总最新护理级别、饮食、活动、皮肤、睡眠、二便及穿刺/伤口部位', 'Latest nursing level, diet, mobility, skin, sleep, elimination, and access site')}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {summary.latestCareEntry ? (
              <>
                <dl className="grid grid-cols-2 gap-2">
                  <div className="rounded-md border bg-muted/15 p-2">
                    <dt className="text-muted-foreground">{t('护理级别', 'Nursing level')}</dt>
                    <dd className="mt-0.5 font-medium">
                      {summary.currentNursingLevel ? nursingLevelLabel(summary.currentNursingLevel, locale) : '—'}
                    </dd>
                  </div>
                  <div className="rounded-md border bg-muted/15 p-2">
                    <dt className="text-muted-foreground">{t('饮食', 'Diet')}</dt>
                    <dd className="mt-0.5 font-medium">
                      {summary.currentDietStatus ? dietStatusLabel(summary.currentDietStatus, locale) : '—'}
                    </dd>
                  </div>
                  <div className="rounded-md border bg-muted/15 p-2">
                    <dt className="text-muted-foreground">{t('活动能力', 'Activity')}</dt>
                    <dd className="mt-0.5 font-medium">
                      {summary.currentActivityLevel ? activityLevelLabel(summary.currentActivityLevel, locale) : '—'}
                    </dd>
                  </div>
                  <div className="rounded-md border bg-muted/15 p-2">
                    <dt className="text-muted-foreground">{t('皮肤评估', 'Skin')}</dt>
                    <dd className="mt-0.5 font-medium">
                      {summary.currentSkinStatus ? skinStatusLabel(summary.currentSkinStatus, locale) : '—'}
                    </dd>
                  </div>
                </dl>

                {summary.latestCareEntry.sleepSummary ? (
                  <div className="rounded-md border bg-background p-2">
                    <span className="text-muted-foreground">{t('睡眠与精神：', 'Sleep & mood: ')}</span>
                    <span>{summary.latestCareEntry.sleepSummary}</span>
                  </div>
                ) : null}

                {summary.latestCareEntry.bowelBladderSummary ? (
                  <div className="rounded-md border bg-background p-2">
                    <span className="text-muted-foreground">{t('二便情况：', 'Elimination: ')}</span>
                    <span>{summary.latestCareEntry.bowelBladderSummary}</span>
                  </div>
                ) : null}

                {summary.latestCareEntry.cathetersAndLines.length > 0 ? (
                  <div className="space-y-1.5">
                    <p className="font-medium text-muted-foreground">{t('在位管路与监护', 'Active lines & monitoring')}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {summary.latestCareEntry.cathetersAndLines.map((line, idx) => (
                        <Badge key={`${line}-${idx}`} variant="outline" className="font-normal">
                          {line}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : null}

                {latestPuncture ? (
                  <div className={cn(
                    'rounded-lg border p-2.5 space-y-1.5',
                    punctureState === 'critical'
                      ? 'border-destructive/50 bg-destructive/10'
                      : punctureState === 'warning'
                        ? 'border-warning/50 bg-warning/10'
                        : 'border-success/40 bg-success/10',
                  )}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">{latestPuncture.siteLabel}</span>
                      <Badge
                        variant="outline"
                        className={cn(
                          punctureState === 'critical'
                            ? 'border-destructive/50 text-destructive'
                            : punctureState === 'warning'
                              ? 'border-warning/50 text-warning'
                              : 'border-success/40 text-success',
                        )}
                      >
                        {latestPuncture.dressingIntact ? t('敷料干燥完整', 'Dressing dry') : t('敷料待更换', 'Dressing wet/loose')}
                      </Badge>
                    </div>
                    <p className="text-muted-foreground">
                      {punctureBleedingLabel(latestPuncture.bleedingOrHematoma, locale)} · {puncturePulseLabel(latestPuncture.distalPulse, locale)} · {punctureLimbLabel(latestPuncture.limbTemperatureColor, locale)}
                    </p>
                    {latestPuncture.compressionBandNote ? (
                      <p className="text-[11px] text-foreground">{latestPuncture.compressionBandNote}</p>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : (
              <p className="py-4 text-center text-muted-foreground">
                {t('尚未登记每日照料状态，可点击右上角「照料/交班」补充。', 'No daily care status recorded yet.')}
              </p>
            )}
          </CardContent>
        </Card>

        {/* Right: SBAR Shift Rounds & Doctor Round Timeline */}
        <Card className="lg:col-span-3">
          <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
            <div>
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <StethoscopeIcon aria-hidden="true" className="size-4 text-primary" />
                {t('护理交班与查房巡视动态 (SBAR)', 'Shift rounds & SBAR handover feed')}
              </CardTitle>
              <CardDescription className="text-xs">
                {t('按时间倒序展示班次交班、症状变化与提请管床医生关注事项', 'Reverse-chronological shift handovers, symptoms, and escalations')}
              </CardDescription>
            </div>
            {canWrite ? (
              <Button type="button" size="xs" variant="outline" disabled={write.blocked} onClick={() => setCareDialogOpen(true)}>
                <PlusIcon aria-hidden="true" data-icon="inline-start" />
                {isDoctor ? t('记查房', 'Add round') : t('记交班', 'Add SBAR')}
              </Button>
            ) : null}
          </CardHeader>
          <CardContent>
            {filteredCare.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">
                {t('当前筛选日暂无交班或查房巡视记录。', 'No handover or rounding entries in this range.')}
              </p>
            ) : (
              <ol className="space-y-3">
                {filteredCare.map(entry => (
                  <li
                    key={entry.id}
                    className={cn(
                      'rounded-lg border p-3 text-xs space-y-2',
                      entry.escalateToDoctor ? 'border-warning/60 bg-warning/10' : 'bg-background',
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">{careEntryKindLabel(entry.entryKind, locale)}</Badge>
                        <Badge variant="secondary">{shiftLabel(entry.shiftCode, locale)}</Badge>
                        {entry.escalateToDoctor ? (
                          <Badge variant="outline" className="border-warning/60 bg-warning/20 text-warning">
                            {t('提请医生关注', 'Escalated to doctor')}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="tabular-nums text-muted-foreground">
                        {formatShanghaiMinute(entry.recordedAt).slice(5)} · {entry.recordedByDisplay}
                      </span>
                    </div>
                    {entry.symptomStatus ? (
                      <p className="font-medium text-foreground">
                        {t('症状观察：', 'Symptoms: ')}{entry.symptomStatus}
                      </p>
                    ) : null}
                    <p className="leading-relaxed text-foreground/90 whitespace-pre-wrap">{entry.sbarSummary}</p>
                    {isDoctor && canWrite && summary.unacknowledgedEscalationCount > 0 && (entry.escalateToDoctor || entry.entryKind === 'escalation') ? (
                      <div className="flex justify-end pt-1">
                        <Button
                          agentResponsibility
                          className="h-6 gap-1 border-success/50 bg-success/10 text-[11px] text-success hover:bg-success/20"
                          data-agent-confirm={t('写入查房回应并确认护理交班', 'Record doctor round acknowledgement')}
                          data-testid="sbar-quick-ack-btn"
                          disabled={write.blocked}
                          size="xs"
                          type="button"
                          variant="outline"
                          onClick={() => quickAcknowledgeEscalation(entry.sbarSummary)}
                        >
                          <CheckIcon aria-hidden="true" className="size-3" />
                          <span>{t('查房已阅并回应', 'Acknowledge in round')}</span>
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Quick Recording Dialogs */}
      <RecordVitalSignsDialog
        bundle={bundle}
        defaultRecordedAt={virtualTime}
        locale={locale}
        onOpenChange={setVitalDialogOpen}
        open={vitalDialogOpen}
        write={write}
      />
      <RecordFluidIoDialog
        bundle={bundle}
        defaultRecordedAt={virtualTime}
        locale={locale}
        onOpenChange={setFluidDialogOpen}
        open={fluidDialogOpen}
        write={write}
      />
      <RecordGlucoseDialog
        bundle={bundle}
        defaultRecordedAt={virtualTime}
        locale={locale}
        onOpenChange={setGlucoseDialogOpen}
        open={glucoseDialogOpen}
        write={write}
      />
      <RecordDailyCareDialog
        bundle={bundle}
        defaultRecordedAt={virtualTime}
        isDoctor={isDoctor}
        locale={locale}
        onOpenChange={setCareDialogOpen}
        open={careDialogOpen}
        write={write}
      />
    </div>
  )
}
