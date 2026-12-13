import type {
  InpatientGlucoseSlot,
  InpatientMonitoringBundle,
} from '@clinmesh/contracts/inpatient-monitoring'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ActivityIcon,
  AlertTriangleIcon,
  ClipboardCheckIcon,
  DropletsIcon,
  HeartPulseIcon,
  PlusIcon,
  ShieldAlertIcon,
  StethoscopeIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InpatientMonitoringChart } from './inpatient-monitoring-chart.tsx'
import {
  RecordDailyCareDialog,
  RecordFluidIoDialog,
  RecordGlucoseDialog,
  RecordVitalSignsDialog,
} from './inpatient-monitoring-dialogs.tsx'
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
 * Compact persistent rounding strip shown in the inpatient header across all tabs.
 * Gives doctors and nurses instant sight of nursing level, latest MEWS, 24h fluid balance, and watch flags.
 */
export function InpatientMonitoringHeaderAnchor({
  activeStage,
  bundle,
  locale,
  onOpenMonitoring,
}: {
  activeStage: string
  bundle: InpatientMonitoringBundle | undefined
  locale: WorkspaceLocale
  onOpenMonitoring: () => void
}): React.JSX.Element | null {
  if (!bundle) return null
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const { summary } = bundle
  const hasAny =
    summary.latestVital !== null
    || summary.todayFluidBalance !== null
    || summary.currentNursingLevel !== null
    || summary.watchFlags.length > 0
  if (!hasAny) return null

  const net = summary.todayFluidBalance?.netBalanceMl
  const netLabel = net === undefined ? null : `${net >= 0 ? '+' : ''}${net} mL`

  return (
    <section
      aria-label={t('每日照料与监测摘要锚点', 'Daily care and monitoring anchor')}
      className="flex flex-wrap items-center gap-1.5"
    >
      {summary.currentNursingLevel ? (
        <Badge variant="outline" className="border-info/40 bg-info/10 text-info">
          {nursingLevelLabel(summary.currentNursingLevel, locale)}
        </Badge>
      ) : null}
      {summary.latestMews ? (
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
          className="h-6 gap-1 rounded-md px-2 text-xs tabular-nums"
        >
          <DropletsIcon aria-hidden="true" className="size-3 text-info" />
          <span>{t(`24h 净平衡 ${netLabel}`, `24h Net ${netLabel}`)}</span>
        </Button>
      ) : null}
      {summary.watchFlags.slice(0, 2).map(flag => (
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
      {activeStage !== 'monitoring' && summary.watchFlags.length === 0 && summary.latestVital ? (
        <Button type="button" variant="ghost" size="xs" onClick={onOpenMonitoring} className="h-6 px-2 text-xs text-muted-foreground">
          {t('查看照料与监测 →', 'Open monitoring →')}
        </Button>
      ) : null}
    </section>
  )
}

export function InpatientMonitoring({
  bundle,
  error,
  isPending,
  locale,
  onRetry,
  session,
  write,
}: {
  bundle: InpatientMonitoringBundle | undefined
  error: unknown
  isPending: boolean
  locale: WorkspaceLocale
  onRetry: () => void
  session: SessionContext
  write: Write
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const role = session.actor.roleCode
  const isDoctor = role === 'inpatient-doctor'
  const canWrite = (role === 'ward-nurse' || isDoctor) && bundle !== undefined && !bundle.readOnly

  const [selectedDay, setSelectedDay] = useState<string>('all')
  const [vitalsView, setVitalsView] = useState<'chart' | 'table'>('chart')
  const [vitalDialogOpen, setVitalDialogOpen] = useState(false)
  const [fluidDialogOpen, setFluidDialogOpen] = useState(false)
  const [glucoseDialogOpen, setGlucoseDialogOpen] = useState(false)
  const [careDialogOpen, setCareDialogOpen] = useState(false)

  const effectiveDay = useMemo(() => {
    if (!bundle) return 'all'
    if (selectedDay === 'all') return 'all'
    return bundle.businessDays.includes(selectedDay) ? selectedDay : 'all'
  }, [bundle, selectedDay])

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
  const filteredVitals = effectiveDay === 'all'
    ? bundle.vitalSignsHistory
    : bundle.vitalSignsHistory.filter(item => item.businessDay === effectiveDay)
  const filteredFluids = effectiveDay === 'all'
    ? bundle.fluidEntries
    : bundle.fluidEntries.filter(item => item.businessDay === effectiveDay)
  const filteredGlucose = effectiveDay === 'all'
    ? bundle.glucoseReadings
    : bundle.glucoseReadings.filter(item => item.businessDay === effectiveDay)
  const filteredCare = (effectiveDay === 'all'
    ? bundle.dailyCareEntries
    : bundle.dailyCareEntries.filter(item => item.businessDay === effectiveDay)
  ).slice().reverse()

  const activeFluidBalance = effectiveDay === 'all'
    ? summary.todayFluidBalance
    : bundle.dailyFluidBalances.find(item => item.businessDay === effectiveDay) ?? null

  const glucoseGridDay = effectiveDay === 'all'
    ? (summary.latestGlucose?.businessDay ?? summary.todayBusinessDay)
    : effectiveDay
  const glucoseBySlot = new Map(
    bundle.glucoseReadings
      .filter(item => item.businessDay === glucoseGridDay)
      .map(item => [item.slot, item] as const),
  )

  const latestPuncture = summary.currentPunctureSite
  const punctureState = latestPuncture ? punctureSiteAlertState(latestPuncture) : null

  return (
    <div className="space-y-4">
      {/* Top toolbar: Day switcher + Quick recording actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">{t('住院日视图', 'Hospital day')}</span>
          <ToggleGroup
            aria-label={t('按住院自然日筛选监测记录', 'Filter monitoring by hospital day')}
            variant="outline"
            size="sm"
            value={[effectiveDay]}
            onValueChange={(vals) => {
              const first = vals[0]
              if (first) setSelectedDay(first)
            }}
          >
            <ToggleGroupItem value="all">{t('全部（趋势）', 'All (trend)')}</ToggleGroupItem>
            {bundle.businessDays.map(day => (
              <ToggleGroupItem key={day} value={day} className="tabular-nums">
                {formatShortShanghaiDay(day)}
                {day === summary.todayBusinessDay ? t(' 今日', ' Today') : ''}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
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

      {/* Row 1: 4-Card Rounding Overview */}
      <section aria-label={t('查房监测核心概览', 'Rounding overview')} className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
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
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-base font-semibold tabular-nums text-foreground">
                    {summary.latestVital.bloodPressure.systolicMmHg}/{summary.latestVital.bloodPressure.diastolicMmHg}
                    <span className="ml-0.5 text-[11px] font-normal text-muted-foreground">mmHg</span>
                  </span>
                  <span className={cn('text-sm font-semibold tabular-nums', (summary.latestVital.pulseBpm < 55 || summary.latestVital.pulseBpm >= 110) && 'text-warning')}>
                    HR {summary.latestVital.pulseBpm}
                  </span>
                </div>
                <p className="tabular-nums text-muted-foreground">
                  T {summary.latestVital.temperatureC.toFixed(1)}°C · RR {summary.latestVital.respirationBpm} · SpO2 {summary.latestVital.oxygenSaturationPct}%
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {formatShanghaiMinute(summary.latestVital.recordedAt).slice(5)} · {zh ? summary.latestMews?.actionZh : summary.latestMews?.actionEn}
                </p>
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
              {activeFluidBalance ? (
                <Badge variant="outline" className="tabular-nums">
                  {formatShortShanghaiDay(activeFluidBalance.businessDay)}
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
                <p className="tabular-nums text-[11px] text-muted-foreground">
                  {t('尿量', 'Urine')} {activeFluidBalance.urineMl} mL · {t('输液', 'IV')} {activeFluidBalance.ivInfusionMl} mL
                </p>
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
            aria-label={t('切换体征趋势图或表格视图', 'Switch vitals chart or table view')}
            variant="outline"
            size="sm"
            value={[vitalsView]}
            onValueChange={(vals) => {
              const first = vals[0]
              if (first === 'chart' || first === 'table') setVitalsView(first)
            }}
          >
            <ToggleGroupItem value="chart">{t('趋势图', 'Trend chart')}</ToggleGroupItem>
            <ToggleGroupItem value="table">{t('分班表格', 'Shift table')}</ToggleGroupItem>
          </ToggleGroup>
        </CardHeader>
        <CardContent>
          {vitalsView === 'chart' ? (
            <InpatientMonitoringChart
              events={bundle.clinicalEvents}
              locale={locale}
              vitals={filteredVitals}
            />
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
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
            <div>
              <CardTitle className="text-sm">{t('24h 出入量明细与日汇总', '24h fluid intake & output')}</CardTitle>
              <CardDescription className="text-xs">
                {t('用于造影术后水化、心衰容量负荷与少尿监测', 'Tracks post-procedure hydration, fluid balance, and urine output')}
              </CardDescription>
            </div>
            {canWrite ? (
              <Button type="button" size="xs" variant="outline" disabled={write.blocked} onClick={() => setFluidDialogOpen(true)}>
                <PlusIcon aria-hidden="true" data-icon="inline-start" />
                {t('新增', 'Add')}
              </Button>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-3">
            {bundle.dailyFluidBalances.length > 0 ? (
              <div className="grid gap-2 sm:grid-cols-2">
                {bundle.dailyFluidBalances.slice(-2).map(bal => (
                  <div key={bal.businessDay} className="rounded-md border bg-muted/20 p-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium tabular-nums">{formatShortShanghaiDay(bal.businessDay)}</span>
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

            {filteredFluids.length === 0 ? (
              <p className="py-3 text-center text-xs text-muted-foreground">
                {t('当前时段暂无出入量明细。', 'No fluid I/O records in this range.')}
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
        locale={locale}
        onOpenChange={setVitalDialogOpen}
        open={vitalDialogOpen}
        write={write}
      />
      <RecordFluidIoDialog
        bundle={bundle}
        locale={locale}
        onOpenChange={setFluidDialogOpen}
        open={fluidDialogOpen}
        write={write}
      />
      <RecordGlucoseDialog
        bundle={bundle}
        locale={locale}
        onOpenChange={setGlucoseDialogOpen}
        open={glucoseDialogOpen}
        write={write}
      />
      <RecordDailyCareDialog
        bundle={bundle}
        isDoctor={isDoctor}
        locale={locale}
        onOpenChange={setCareDialogOpen}
        open={careDialogOpen}
        write={write}
      />
    </div>
  )
}
