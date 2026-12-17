import type { InpatientStage } from '@clinmesh/contracts/agent'
import type { InpatientAdmission, inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import type {
  InpatientWardBedMonitoringItem,
  InpatientWardBedRiskTier,
  InpatientWardMonitoringOverview,
} from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent } from '@clinmesh/ui/components/card'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowRightIcon,
  BedDoubleIcon,
  HeartPulseIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  StethoscopeIcon,
} from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import type { z } from 'zod'
import { inpatientCareDay } from '../../shell/inpatient-scope.ts'
import { patientAge } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  mewsBadgeClass,
  mewsRiskLabel,
  nursingLevelLabel,
} from './inpatient-monitoring-labels.ts'

type WardFilter = 'all' | 'high' | 'todo' | 'perioperative'

interface InpatientWardBoardProps {
  admissions: readonly InpatientAdmission[]
  catalog: z.infer<typeof inpatientCatalogSchema> | undefined
  isPending: boolean
  locale: WorkspaceLocale
  onRefresh: () => void
  onSelectAdmission: (admissionId: string, stage?: InpatientStage) => void
  radarSlot?: ReactNode
  virtualTime: string | undefined
  wardMonitoring: InpatientWardMonitoringOverview | undefined
}

function buildFallbackBeds(
  admissions: readonly InpatientAdmission[],
  catalog: z.infer<typeof inpatientCatalogSchema> | undefined,
  virtualTime: string | undefined,
): InpatientWardBedMonitoringItem[] {
  const wardsById = new Map((catalog?.wards ?? []).map(w => [w.id, w]))
  const admissionById = new Map(admissions.map(a => [a.id, a]))
  const beds = catalog?.beds ?? []

  if (beds.length > 0) {
    return beds.map((bed) => {
      const adm = bed.admissionId ? admissionById.get(bed.admissionId) : undefined
      const wardName = wardsById.get(bed.wardId)?.name ?? bed.wardId
      if (!adm) {
        return {
          admissionId: null,
          admissionStatus: null,
          admittedAt: null,
          bedId: bed.id,
          bedName: bed.name,
          currentNursingLevel: null,
          diagnosisCount: 0,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: null,
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: null,
          latestVital: null,
          occupied: false,
          patientBirthDate: null,
          patientGender: null,
          patientId: null,
          patientName: null,
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: null,
          recentVitals: [],
          riskTier: 'empty' as const,
          roomId: bed.roomId,
          stayDay: null,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 0,
          unacknowledgedReportCount: 0,
          wardId: bed.wardId,
          wardName,
          watchFlags: [],
        }
      }
      const day = inpatientCareDay(adm, virtualTime) ?? 1
      return {
        admissionId: adm.id,
        admissionStatus: adm.status,
        admittedAt: adm.admittedAt ?? null,
        bedId: bed.id,
        bedName: bed.name,
        currentNursingLevel: null,
        diagnosisCount: 0,
        firstVital: null,
        hasStandbyPciDecision: false,
        inpatientNumber: adm.inpatientNumber,
        latestCareEntry: null,
        latestGlucose: null,
        latestMews: null,
        latestVital: null,
        occupied: true,
        patientBirthDate: adm.patientBirthDate ?? null,
        patientGender: adm.patientGender ?? null,
        patientId: adm.patientId,
        patientName: adm.patientName,
        pendingInvestigationCount: 0,
        pendingSurgeryCount: 0,
        primaryDiagnosisDisplay: adm.referralReason ?? null,
        recentVitals: [],
        riskTier: 'low' as const,
        roomId: bed.roomId,
        stayDay: day,
        todayFluidBalance: null,
        unacknowledgedEscalationCount: 0,
        unacknowledgedReportCount: 0,
        wardId: bed.wardId,
        wardName,
        watchFlags: [],
      }
    })
  }

  return admissions.map((adm, index) => ({
    admissionId: adm.id,
    admissionStatus: adm.status,
    admittedAt: adm.admittedAt ?? null,
    bedId: adm.bedId ?? `bed-${index + 1}`,
    bedName: adm.bedId ?? `${index + 1}床`,
    currentNursingLevel: null,
    diagnosisCount: 0,
    firstVital: null,
    hasStandbyPciDecision: false,
    inpatientNumber: adm.inpatientNumber,
    latestCareEntry: null,
    latestGlucose: null,
    latestMews: null,
    latestVital: null,
    occupied: true,
    patientBirthDate: adm.patientBirthDate ?? null,
    patientGender: adm.patientGender ?? null,
    patientId: adm.patientId,
    patientName: adm.patientName,
    pendingInvestigationCount: 0,
    pendingSurgeryCount: 0,
    primaryDiagnosisDisplay: adm.referralReason ?? null,
    recentVitals: [],
    riskTier: 'low' as const,
    roomId: 'room-default',
    stayDay: inpatientCareDay(adm, virtualTime) ?? 1,
    todayFluidBalance: null,
    unacknowledgedEscalationCount: 0,
    unacknowledgedReportCount: 0,
    wardId: adm.wardId,
    wardName: wardsById.get(adm.wardId)?.name ?? adm.wardId,
    watchFlags: [],
  }))
}

function riskBorderClass(tier: InpatientWardBedRiskTier): string {
  switch (tier) {
    case 'high':
      return 'border-l-4 border-l-destructive'
    case 'medium':
    case 'watch':
      return 'border-l-4 border-l-warning'
    case 'low':
      return 'border-l-4 border-l-success'
    case 'empty':
      return 'border-dashed'
  }
}

function sparklineStrokeClass(tier: InpatientWardBedRiskTier): string {
  switch (tier) {
    case 'high':
      return 'stroke-destructive'
    case 'medium':
    case 'watch':
      return 'stroke-warning'
    default:
      return 'stroke-info'
  }
}

function BedHrSparkline({
  points,
  riskTier,
  locale,
}: {
  points: readonly { readonly pulseBpm: number }[]
  riskTier: InpatientWardBedRiskTier
  locale: WorkspaceLocale
}): React.JSX.Element | null {
  if (points.length < 2) return null
  const values = points.map(p => p.pulseBpm)
  const minVal = Math.min(...values, 50)
  const maxVal = Math.max(...values, 100)
  const span = Math.max(10, maxVal - minVal)
  const width = 92
  const height = 26
  const padX = 3
  const padY = 3
  const coords = values.map((v, idx) => {
    const x = padX + (idx / (values.length - 1)) * (width - padX * 2)
    const y = padY + (1 - (v - minVal) / span) * (height - padY * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const lastCoord = coords.at(-1)!.split(',')
  return (
    <svg
      aria-label={locale === 'zh-CN' ? '近期心率趋势微图' : 'Recent heart rate sparkline'}
      className="h-6 w-[92px] shrink-0 overflow-visible"
      role="img"
      viewBox={`0 0 ${width} ${height}`}
    >
      <polyline
        className={cn('fill-none', sparklineStrokeClass(riskTier))}
        points={coords.join(' ')}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={1.75}
      />
      <circle
        className={cn(
          riskTier === 'high' ? 'fill-destructive' : riskTier === 'medium' || riskTier === 'watch' ? 'fill-warning' : 'fill-info',
        )}
        cx={Number(lastCoord[0])}
        cy={Number(lastCoord[1])}
        r={2.5}
      />
    </svg>
  )
}

function formatDelta(current: number | undefined, baseline: number | undefined, unit = ''): string | null {
  if (current === undefined || baseline === undefined) return null
  const diff = Math.round(current - baseline)
  if (diff === 0) return null
  return `${diff > 0 ? '↑+' : '↓'}${diff}${unit}`
}

export function InpatientWardBoard({
  admissions,
  catalog,
  isPending,
  locale,
  onRefresh,
  onSelectAdmission,
  radarSlot,
  virtualTime,
  wardMonitoring,
}: InpatientWardBoardProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const [filter, setFilter] = useState<WardFilter>('all')

  const beds = useMemo(
    () => wardMonitoring?.beds ?? buildFallbackBeds(admissions, catalog, virtualTime),
    [admissions, catalog, virtualTime, wardMonitoring],
  )

  const summary = useMemo(() => {
    if (wardMonitoring?.summary) return wardMonitoring.summary
    const occupied = beds.filter(b => b.occupied)
    return {
      emptyBeds: beds.length - occupied.length,
      escalationCount: occupied.reduce((sum, b) => sum + b.unacknowledgedEscalationCount, 0),
      highRiskCount: occupied.filter(b => b.riskTier === 'high').length,
      occupiedBeds: occupied.length,
      pendingDecisionCount: occupied.filter(
        b => b.hasStandbyPciDecision || b.unacknowledgedReportCount > 0 || b.unacknowledgedEscalationCount > 0,
      ).length,
      totalBeds: beds.length,
      watchCount: occupied.filter(b => b.riskTier === 'medium' || b.riskTier === 'watch').length,
    }
  }, [beds, wardMonitoring])

  const filterCounts = useMemo(() => {
    const high = beds.filter(b => b.occupied && b.riskTier === 'high').length
    const todo = beds.filter(
      b => b.occupied && (
        b.unacknowledgedEscalationCount > 0
        || b.hasStandbyPciDecision
        || b.unacknowledgedReportCount > 0
        || b.pendingSurgeryCount > 0
      ),
    ).length
    const perioperative = beds.filter(b => b.occupied && (b.hasStandbyPciDecision || b.pendingSurgeryCount > 0)).length
    return { high, perioperative, todo }
  }, [beds])

  const filteredBeds = useMemo(() => {
    const sorted = [...beds].sort((a, b) => {
      if (a.occupied !== b.occupied) return a.occupied ? -1 : 1
      const tierRank: Record<InpatientWardBedRiskTier, number> = {
        empty: 5,
        high: 0,
        low: 3,
        medium: 1,
        watch: 2,
      }
      const rankDiff = tierRank[a.riskTier] - tierRank[b.riskTier]
      if (rankDiff !== 0) return rankDiff
      return a.bedName.localeCompare(b.bedName, 'zh-CN')
    })

    if (filter === 'all') return sorted
    if (filter === 'high') {
      return sorted.filter(b => b.occupied && b.riskTier === 'high')
    }
    if (filter === 'todo') {
      return sorted.filter(
        b => b.occupied && (
          b.unacknowledgedEscalationCount > 0
          || b.hasStandbyPciDecision
          || b.unacknowledgedReportCount > 0
          || b.pendingSurgeryCount > 0
        ),
      )
    }
    return sorted.filter(b => b.occupied && (b.hasStandbyPciDecision || b.pendingSurgeryCount > 0))
  }, [beds, filter])

  const wardTitle = wardMonitoring?.wards[0]?.name
    ?? catalog?.wards[0]?.name
    ?? t('住院病区', 'Inpatient ward')

  const refDate = virtualTime ? new Date(Date.parse(virtualTime) + 8 * 3_600_000) : undefined

  if (isPending && beds.length === 0) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map(idx => <Skeleton key={idx} className="h-20 w-full rounded-lg" />)}
        </div>
        <div className="grid gap-3 lg:grid-cols-2">
          {[0, 1, 2, 3].map(idx => <Skeleton key={idx} className="h-44 w-full rounded-lg" />)}
        </div>
      </div>
    )
  }

  return (
    <section
      aria-label={t('病区床位全景监护板', 'Ward bed telemetry board')}
      className="flex flex-col gap-3.5"
      data-testid="inpatient-ward-board"
    >
      {/* Header & Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">
            {wardTitle} · {t('床位全景监护板', 'Bed telemetry board')}
          </h2>
          <Badge variant="outline" className="tabular-nums text-xs">
            {t(`在床 ${summary.occupiedBeds}/${summary.totalBeds}`, `${summary.occupiedBeds}/${summary.totalBeds} occupied`)}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            aria-label={t('按风险与待办筛选床位', 'Filter ward beds')}
            data-view-switch=""
            size="sm"
            value={[filter]}
            variant="outline"
            onValueChange={(vals) => {
              const first = vals[0]
              if (first === 'all' || first === 'high' || first === 'todo' || first === 'perioperative') {
                setFilter(first)
              }
            }}
          >
            <ToggleGroupItem value="all">{t('全部床位', 'All')}</ToggleGroupItem>
            <ToggleGroupItem value="high">
              {t('高危预警', 'High risk')}
              {filterCounts.high > 0 ? (
                <Badge className="ml-1 h-4 px-1 text-[10px] tabular-nums" variant="destructive">
                  {filterCounts.high}
                </Badge>
              ) : null}
            </ToggleGroupItem>
            <ToggleGroupItem value="todo">
              {t('待医生处理', 'Action needed')}
              {filterCounts.todo > 0 ? (
                <Badge className="ml-1 h-4 px-1 text-[10px] tabular-nums" variant="warning">
                  {filterCounts.todo}
                </Badge>
              ) : null}
            </ToggleGroupItem>
            <ToggleGroupItem value="perioperative">
              {t('围术期', 'Perioperative')}
              {filterCounts.perioperative > 0 ? (
                <Badge className="ml-1 h-4 px-1 text-[10px] tabular-nums" variant="info">
                  {filterCounts.perioperative}
                </Badge>
              ) : null}
            </ToggleGroupItem>
          </ToggleGroup>

          <Button
            aria-label={t('刷新病区监护数据', 'Refresh ward telemetry')}
            size="sm"
            type="button"
            variant="outline"
            onClick={onRefresh}
          >
            <RefreshCwIcon aria-hidden="true" className="size-3.5" />
            <span>{t('刷新', 'Refresh')}</span>
          </Button>
        </div>
      </div>

      {/* Ward KPI Strip */}
      <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-4">
        <Card className="gap-1 py-2.5 shadow-none">
          <CardContent className="px-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{t('在床 / 总床位', 'Occupied / total')}</span>
              <BedDoubleIcon aria-hidden="true" className="size-3.5 text-info" />
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-lg font-bold tabular-nums text-foreground">
                {summary.occupiedBeds} / {summary.totalBeds}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t(`空床 ${summary.emptyBeds} 张`, `${summary.emptyBeds} free`)}
              </span>
            </div>
          </CardContent>
        </Card>

        <Card
          className={cn(
            'gap-1 py-2.5 shadow-none',
            summary.highRiskCount > 0 && 'border-destructive/40 bg-destructive/5',
          )}
        >
          <CardContent className="px-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{t('高危预警 (MEWS ≥ 4)', 'High risk (MEWS ≥ 4)')}</span>
              <ShieldAlertIcon aria-hidden="true" className={cn('size-3.5', summary.highRiskCount > 0 ? 'text-destructive' : 'text-muted-foreground')} />
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className={cn('text-lg font-bold tabular-nums', summary.highRiskCount > 0 ? 'text-destructive' : 'text-foreground')}>
                {summary.highRiskCount}
              </span>
              <span className="text-xs text-muted-foreground">
                {summary.highRiskCount > 0 ? t('需立即优先查房', 'Immediate review') : t('暂无高危床位', 'No critical beds')}
              </span>
            </div>
          </CardContent>
        </Card>

        <Card
          className={cn(
            'gap-1 py-2.5 shadow-none',
            summary.escalationCount > 0 && 'border-warning/40 bg-warning/5',
          )}
        >
          <CardContent className="px-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{t('护理交班升级', 'Nursing escalations')}</span>
              <AlertTriangleIcon aria-hidden="true" className={cn('size-3.5', summary.escalationCount > 0 ? 'text-warning' : 'text-muted-foreground')} />
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className={cn('text-lg font-bold tabular-nums', summary.escalationCount > 0 ? 'text-warning' : 'text-foreground')}>
                {summary.escalationCount}
              </span>
              <span className="text-xs text-muted-foreground">
                {summary.escalationCount > 0 ? t('条待医生查房回应', 'awaiting physician round') : t('全部已回应', 'All acknowledged')}
              </span>
            </div>
          </CardContent>
        </Card>

        <Card className="gap-1 py-2.5 shadow-none">
          <CardContent className="px-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{t('重点关注 / 待决策', 'Watch & decisions')}</span>
              <StethoscopeIcon aria-hidden="true" className="size-3.5 text-info" />
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-lg font-bold tabular-nums text-foreground">
                {summary.pendingDecisionCount}
              </span>
              <span className="text-xs text-muted-foreground">
                {t(`重点观察 ${summary.watchCount} 床`, `${summary.watchCount} watch beds`)}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Optional Ward AI Rounding Radar Slot (Slice 4) */}
      {radarSlot}

      {/* Bed Telemetry Grid */}
      {filteredBeds.length === 0 ? (
        <Card className="border-dashed py-8 text-center shadow-none">
          <CardContent>
            <p className="text-sm text-muted-foreground">
              {t('当前筛选条件下暂无符合床位，可切换至「全部床位」查看全病区状态。', 'No beds match this filter. Switch to All to inspect the ward.')}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {filteredBeds.map((bed) => {
            if (!bed.occupied || bed.admissionId === null) {
              return (
                <article
                  key={bed.bedId}
                  aria-label={`${bed.bedName} ${t('空床', 'Empty bed')}`}
                  className="flex min-h-[168px] flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/20 p-5 text-center text-muted-foreground"
                  data-ward-bed-id={bed.bedId}
                >
                  <Badge variant="outline" className="font-mono text-xs">{bed.bedName}</Badge>
                  <p className="text-sm font-medium text-foreground/80">{t('空床可用', 'Available empty bed')}</p>
                  <p className="text-xs">{t('支持接收新入院、转科或门诊绿色通道转入', 'Ready for new admissions or outpatient referrals')}</p>
                </article>
              )
            }

            const admissionId = bed.admissionId
            const age = bed.patientBirthDate && refDate ? patientAge(bed.patientBirthDate, refDate) : undefined
            const genderText = bed.patientGender === 'female' ? t('女', 'F') : bed.patientGender === 'male' ? t('男', 'M') : null
            const hrDelta = formatDelta(bed.latestVital?.pulseBpm, bed.firstVital?.pulseBpm)
            const spo2Delta = formatDelta(bed.latestVital?.oxygenSaturationPct, bed.firstVital?.oxygenSaturationPct, '%')
            const netMl = bed.todayFluidBalance?.netBalanceMl
            const netText = netMl === undefined ? '—' : `${netMl >= 0 ? '+' : ''}${netMl}`

            return (
              <article
                key={bed.bedId}
                aria-label={`${bed.bedName} ${bed.patientName ?? ''}`}
                className={cn(
                  'flex cursor-pointer flex-col gap-2.5 rounded-lg border border-border bg-card p-3 transition-colors hover:border-info/50 hover:bg-muted/20',
                  riskBorderClass(bed.riskTier),
                )}
                data-ward-bed-id={bed.bedId}
                data-ward-bed-risk={bed.riskTier}
                onClick={(event) => {
                  if ((event.target as HTMLElement).closest('button, a')) return
                  onSelectAdmission(admissionId)
                }}
              >
                {/* Top Identity Row */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Badge variant="outline" className="border-info/40 bg-info/10 font-mono text-xs font-semibold text-info">
                      {bed.bedName}
                    </Badge>
                    <span className="min-w-0 truncate text-sm font-semibold text-foreground">
                      {bed.patientName}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {[
                        genderText,
                        age !== undefined && age >= 0 ? t(`${age}岁`, `${age}y`) : null,
                        bed.stayDay !== null ? t(`第 ${bed.stayDay} 天`, `Day ${bed.stayDay}`) : null,
                      ].filter(Boolean).join(' · ')}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {bed.currentNursingLevel ? (
                      <Badge
                        variant="outline"
                        className={cn(
                          'text-[11px]',
                          bed.currentNursingLevel === 'special'
                            ? 'border-destructive/40 bg-destructive/10 text-destructive'
                            : 'border-info/40 bg-info/10 text-info',
                        )}
                      >
                        {nursingLevelLabel(bed.currentNursingLevel, locale)}
                      </Badge>
                    ) : null}
                    {bed.latestMews ? (
                      <Badge variant="outline" className={cn('text-[11px] tabular-nums', mewsBadgeClass(bed.latestMews.riskLevel))}>
                        MEWS {bed.latestMews.total} · {mewsRiskLabel(bed.latestMews.riskLevel, locale)}
                      </Badge>
                    ) : null}
                  </div>
                </div>

                {/* Primary Diagnosis + Sparkline Row */}
                <div className="flex items-center justify-between gap-2">
                  <p className="min-w-0 truncate text-xs font-medium text-foreground/90" title={bed.primaryDiagnosisDisplay ?? undefined}>
                    {bed.primaryDiagnosisDisplay ?? t('待确认住院主诊断', 'Primary diagnosis pending')}
                  </p>
                  <BedHrSparkline locale={locale} points={bed.recentVitals} riskTier={bed.riskTier} />
                </div>

                {/* 4-Metric Telemetry Strip */}
                <div className="grid grid-cols-4 gap-1.5 rounded-md border border-border/80 bg-muted/25 p-2 text-xs">
                  <div className="min-w-0">
                    <div className="text-[10px] text-muted-foreground">{t('血压 mmHg', 'BP')}</div>
                    <div className="truncate font-semibold tabular-nums text-foreground">
                      {bed.latestVital
                        ? `${bed.latestVital.bloodPressure.systolicMmHg}/${bed.latestVital.bloodPressure.diastolicMmHg}`
                        : '—'}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-muted-foreground">{t('心率 bpm', 'HR')}</div>
                    <div className="flex items-baseline gap-1">
                      <span
                        className={cn(
                          'font-semibold tabular-nums',
                          bed.latestVital && (bed.latestVital.pulseBpm >= 110 || bed.latestVital.pulseBpm <= 45)
                            ? 'text-destructive'
                            : bed.latestVital && bed.latestVital.pulseBpm < 55
                              ? 'text-warning'
                              : 'text-foreground',
                        )}
                      >
                        {bed.latestVital ? bed.latestVital.pulseBpm : '—'}
                      </span>
                      {hrDelta ? (
                        <span className="truncate text-[10px] font-medium tabular-nums text-muted-foreground">
                          {hrDelta}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-muted-foreground">SpO₂</div>
                    <div className="flex items-baseline gap-1">
                      <span
                        className={cn(
                          'font-semibold tabular-nums',
                          bed.latestVital && bed.latestVital.oxygenSaturationPct < 90
                            ? 'text-destructive'
                            : bed.latestVital && bed.latestVital.oxygenSaturationPct < 94
                              ? 'text-warning'
                              : 'text-foreground',
                        )}
                      >
                        {bed.latestVital ? `${bed.latestVital.oxygenSaturationPct}%` : '—'}
                      </span>
                      {spo2Delta ? (
                        <span className="truncate text-[10px] font-medium tabular-nums text-muted-foreground">
                          {spo2Delta}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-muted-foreground">{t('24h 净平衡', '24h net')}</div>
                    <div
                      className={cn(
                        'truncate font-semibold tabular-nums',
                        bed.todayFluidBalance?.oliguriaAlert || bed.todayFluidBalance?.balanceAlert !== 'none'
                          ? 'text-warning'
                          : 'text-foreground',
                      )}
                    >
                      {netText === '—' ? '—' : `${netText} mL`}
                    </div>
                  </div>
                </div>

                {/* Actionable Watch Flags */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {bed.hasStandbyPciDecision ? (
                    <Badge variant="outline" className="border-warning/50 bg-warning/15 text-[11px] text-warning">
                      {t('冠脉造影待同台 PCI 决策', 'Standby PCI decision')}
                    </Badge>
                  ) : null}
                  {bed.watchFlags.slice(0, 3).map(flag => (
                    <Badge
                      key={flag.code}
                      variant="outline"
                      className={cn(
                        'text-[11px]',
                        flag.severity === 'critical'
                          ? 'border-destructive/50 bg-destructive/15 text-destructive'
                          : 'border-warning/45 bg-warning/10 text-warning',
                      )}
                    >
                      {zh ? flag.labelZh : flag.labelEn}
                    </Badge>
                  ))}
                  {bed.unacknowledgedReportCount > 0 ? (
                    <Badge variant="outline" className="border-info/45 bg-info/10 text-[11px] text-info">
                      {t(`待阅报告 ${bed.unacknowledgedReportCount} 份`, `${bed.unacknowledgedReportCount} unread reports`)}
                    </Badge>
                  ) : null}
                  {!bed.hasStandbyPciDecision && bed.watchFlags.length === 0 && bed.unacknowledgedReportCount === 0 ? (
                    <Badge variant="outline" className="border-success/40 bg-success/10 text-[11px] text-success">
                      {t('体征平稳 · 可评估出院/随访', 'Stable · discharge ready')}
                    </Badge>
                  ) : null}
                </div>

                {/* Footer Quick-Jump Actions */}
                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
                  <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    <HeartPulseIcon aria-hidden="true" className="size-3" />
                    {bed.unacknowledgedEscalationCount > 0
                      ? t(`有 ${bed.unacknowledgedEscalationCount} 条护理升级待回应`, `${bed.unacknowledgedEscalationCount} escalations`)
                      : bed.latestCareEntry
                        ? t('最新护理照料已同步', 'Daily care synced')
                        : t('待录入首班护理监测', 'Pending initial vitals')}
                  </span>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {bed.hasStandbyPciDecision ? (
                      <Button
                        size="xs"
                        type="button"
                        variant="outline"
                        className="border-warning/50 text-warning hover:bg-warning/10"
                        onClick={() => onSelectAdmission(admissionId, 'surgery')}
                      >
                        {t('去手术决策', 'Surgery decision')}
                        <ArrowRightIcon aria-hidden="true" className="size-3" />
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        type="button"
                        variant="ghost"
                        onClick={() => onSelectAdmission(admissionId, 'orders')}
                      >
                        {t('诊断医嘱', 'Orders')}
                      </Button>
                    )}
                    <Button
                      size="xs"
                      type="button"
                      variant={bed.riskTier === 'high' ? 'destructive' : 'outline'}
                      onClick={() => onSelectAdmission(admissionId, 'monitoring')}
                    >
                      <ActivityIcon aria-hidden="true" className="size-3" />
                      <span>{t('进入监护', 'Monitor')}</span>
                    </Button>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
