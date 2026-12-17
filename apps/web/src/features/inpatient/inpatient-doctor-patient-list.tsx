import type { InpatientAdmission, inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import type {
  InpatientWardBedMonitoringItem,
  InpatientWardMonitoringOverview,
} from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import { LayoutGridIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { z } from 'zod'
import { inpatientCareDay } from '../../shell/inpatient-scope.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InpatientFundingBadge } from '../billing-drg/index.ts'
import { mewsBadgeClass, nursingLevelLabel } from './inpatient-monitoring-labels.ts'
import { inpatientStatus } from './inpatient-patient-workspace.tsx'

type QueueFilter = 'all' | 'high' | 'todo'

/** 医生站左栏临床患者队列：顶部直达病区全景监护板，按风险/待办筛选并展示床位、主诊断、MEWS 与生命体征摘要。 */
export function InpatientDoctorPatientList({
  admissions,
  viewedId,
  catalog,
  virtualTime,
  locale,
  wardMonitoring,
  onSelect,
}: {
  admissions: readonly InpatientAdmission[]
  viewedId: string
  catalog: z.infer<typeof inpatientCatalogSchema> | undefined
  virtualTime: string | undefined
  locale: WorkspaceLocale
  wardMonitoring?: InpatientWardMonitoringOverview | undefined
  onSelect: (admissionId: string | undefined) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const [filter, setFilter] = useState<QueueFilter>('all')

  const bedByAdmissionId = useMemo(() => {
    const map = new Map<string, InpatientWardBedMonitoringItem>()
    for (const bed of wardMonitoring?.beds ?? []) {
      if (bed.occupied && bed.admissionId) map.set(bed.admissionId, bed)
    }
    return map
  }, [wardMonitoring])

  const emptyBeds = useMemo(
    () => (wardMonitoring?.beds ?? []).filter(bed => !bed.occupied),
    [wardMonitoring],
  )

  const filteredAdmissions = useMemo(() => {
    if (filter === 'all') return admissions
    return admissions.filter((item) => {
      const bed = bedByAdmissionId.get(item.id)
      if (!bed) return false
      if (filter === 'high') {
        return bed.riskTier === 'high' || (bed.latestMews?.total ?? 0) >= 3
      }
      return (
        bed.unacknowledgedEscalationCount > 0
        || bed.hasStandbyPciDecision
        || bed.unacknowledgedReportCount > 0
        || bed.pendingSurgeryCount > 0
      )
    })
  }, [admissions, bedByAdmissionId, filter])

  const stageHint = (item: InpatientAdmission): string | undefined => {
    if (item.recordStatus === 'archived') return undefined
    if (item.status === 'registered') return t('等病区护士分床', 'Awaiting ward nurse bed assignment')
    if (item.recordStatus === 'reviewed') return t('等病案人员归档', 'Waiting for medical records to archive')
    if (item.financialStatus === 'settled' && item.recordStatus === 'open') return t('等你提交病案首页', 'Your turn: submit medical record')
    if (item.status === 'departed' && item.financialStatus === 'open') return t('等收费员结算', 'Awaiting cashier settlement')
    return undefined
  }

  const occupiedCount = wardMonitoring?.summary.occupiedBeds ?? admissions.filter(a => a.status === 'admitted' || a.status === 'discharge-pending').length
  const totalBeds = wardMonitoring?.summary.totalBeds ?? catalog?.beds.length ?? admissions.length

  return (
    <div className="flex flex-col gap-2">
      {/* Top Ward Telemetry Overview Entry */}
      <Button
        aria-current={viewedId === '' ? 'true' : undefined}
        className={cn(
          'h-8 w-full justify-between rounded-md border px-2.5 text-xs font-semibold',
          viewedId === ''
            ? 'border-info/50 bg-info/10 text-info hover:bg-info/15'
            : 'border-border bg-muted/30 text-foreground hover:bg-muted/60',
        )}
        data-testid="inpatient-ward-overview-btn"
        type="button"
        variant="ghost"
        onClick={() => onSelect(undefined)}
      >
        <span className="inline-flex items-center gap-1.5">
          <LayoutGridIcon aria-hidden="true" className="size-3.5" />
          <span>{t('病区全景监护板', 'Ward telemetry board')}</span>
        </span>
        {totalBeds > 0 ? (
          <Badge className="h-4 px-1.5 font-mono text-[10px] tabular-nums" variant="outline">
            {occupiedCount}/{totalBeds}
          </Badge>
        ) : null}
      </Button>

      {/* Queue Risk/Todo Filter */}
      {admissions.length > 1 && wardMonitoring ? (
        <ToggleGroup
          aria-label={t('按风险或待办筛选患者队列', 'Filter inpatient queue')}
          className="grid w-full grid-cols-3 gap-1"
          data-view-switch=""
          size="sm"
          value={[filter]}
          variant="outline"
          onValueChange={(vals) => {
            const first = vals[0]
            if (first === 'all' || first === 'high' || first === 'todo') setFilter(first)
          }}
        >
          <ToggleGroupItem className="px-1.5 text-[11px]" value="all">{t('全部', 'All')}</ToggleGroupItem>
          <ToggleGroupItem className="px-1.5 text-[11px]" value="high">{t('高危', 'High')}</ToggleGroupItem>
          <ToggleGroupItem className="px-1.5 text-[11px]" value="todo">{t('待办', 'Todo')}</ToggleGroupItem>
        </ToggleGroup>
      ) : null}

      <ul data-inpatient-queue-items className="flex flex-col gap-1.5">
        {filteredAdmissions.map((item) => {
          const current = item.id === viewedId
          const bedInfo = bedByAdmissionId.get(item.id)
          const ward = catalog?.wards.find(entry => entry.id === item.wardId)?.name
          const bed = bedInfo?.bedName ?? catalog?.beds.find(entry => entry.id === (item.bedId ?? item.lastBedId))?.name
          const day = bedInfo?.stayDay ?? inpatientCareDay(item, virtualTime)
          const fixedStay = item.departedAt !== undefined || item.status === 'departed' || item.status === 'cleared' || item.recordStatus === 'archived'
          const hint = stageHint(item)
          const statusVariant = item.recordStatus === 'archived' || item.status === 'cleared' ? 'outline'
            : item.status === 'admitted' ? 'info'
            : item.financialStatus === 'settled' ? 'secondary' : 'outline'
          const statusText = item.recordStatus === 'archived' ? t('已归档', 'Archived')
            : item.status === 'cleared' ? t('已清床', 'Bed cleared')
            : item.financialStatus === 'settled' ? t('已结算', 'Settled')
            : inpatientStatus(item, locale)

          const riskBorder = bedInfo?.riskTier === 'high'
            ? 'border-l-[3px] border-l-destructive'
            : bedInfo?.riskTier === 'medium' || bedInfo?.riskTier === 'watch'
              ? 'border-l-[3px] border-l-warning'
              : bedInfo?.riskTier === 'low'
                ? 'border-l-[3px] border-l-success'
                : undefined

          const todoParts: string[] = []
          if (bedInfo?.unacknowledgedEscalationCount) {
            todoParts.push(t(`护理升级 ${bedInfo.unacknowledgedEscalationCount}`, `Escalation ${bedInfo.unacknowledgedEscalationCount}`))
          }
          if (bedInfo?.hasStandbyPciDecision) {
            todoParts.push(t('待同台决策', 'Standby PCI'))
          }
          if (bedInfo?.unacknowledgedReportCount) {
            todoParts.push(t(`待阅报告 ${bedInfo.unacknowledgedReportCount}`, `Reports ${bedInfo.unacknowledgedReportCount}`))
          }

          return (
            <li key={item.id}>
              <Button
                aria-current={current ? 'true' : undefined}
                aria-label={`${t('查看', 'View ')}${item.patientName}`}
                className={cn(
                  'h-auto w-full flex-col items-stretch justify-start gap-1 rounded-lg border px-2.5 py-2 text-start font-normal whitespace-normal focus-visible:ring-2 focus-visible:ring-ring',
                  riskBorder,
                  current ? 'border-info/55 bg-accent' : 'border-border/80 bg-card hover:bg-accent/60',
                )}
                type="button"
                variant="ghost"
                onClick={() => onSelect(item.id)}
              >
                <span className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1">
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    {bed ? (
                      <span className="rounded-xs bg-info/10 px-1 py-0.5 font-mono text-[10px] font-semibold text-info">
                        {bed}
                      </span>
                    ) : null}
                    <span className="truncate font-semibold text-foreground">{item.patientName}</span>
                  </span>
                  <span className="inline-flex flex-wrap items-center gap-1">
                    {bedInfo?.latestMews ? (
                      <Badge
                        className={cn('h-4 px-1.5 text-[10px] tabular-nums', mewsBadgeClass(bedInfo.latestMews.riskLevel))}
                        variant="outline"
                      >
                        MEWS {bedInfo.latestMews.total}
                      </Badge>
                    ) : (
                      <Badge variant={statusVariant}>{statusText}</Badge>
                    )}
                    <InpatientFundingBadge compact locale={locale} outstandingFen={item.outstandingFen} />
                  </span>
                </span>

                {bedInfo?.primaryDiagnosisDisplay ? (
                  <span className="truncate text-[11px] font-medium text-foreground/85">
                    {bedInfo.primaryDiagnosisDisplay}
                  </span>
                ) : null}

                <span className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
                  <span>
                    {item.status === 'registered'
                      ? (hint ?? t('等病区护士分床', 'Awaiting ward nurse bed assignment'))
                      : (
                        <>
                          {!bed ? (ward ?? '—') : null}
                          {bedInfo?.currentNursingLevel ? nursingLevelLabel(bedInfo.currentNursingLevel, locale) : null}
                          {day !== undefined ? (
                            <span>
                              {bedInfo?.currentNursingLevel || !bed ? ' · ' : ''}
                              {fixedStay
                                ? <>{t('住院 ', '')}<span className="font-mono tabular-nums">{day}</span>{t(' 天', 'd stay')}</>
                                : <>{t('第 ', 'day ')}<span className="font-mono tabular-nums">{day}</span>{t(' 天', '')}</>}
                            </span>
                          ) : null}
                          {hint ? ` · ${hint}` : ''}
                        </>
                      )}
                  </span>
                  {bedInfo?.latestVital ? (
                    <span className="font-mono text-[10px] tabular-nums">
                      HR {bedInfo.latestVital.pulseBpm} · {bedInfo.latestVital.oxygenSaturationPct}%
                    </span>
                  ) : null}
                </span>

                {todoParts.length > 0 ? (
                  <span
                    className={cn(
                      'truncate text-[11px] font-medium',
                      bedInfo?.riskTier === 'high' ? 'text-destructive' : 'text-warning',
                    )}
                  >
                    {todoParts.join(' · ')}
                  </span>
                ) : null}
              </Button>
            </li>
          )
        })}
      </ul>

      {emptyBeds.length > 0 && filter === 'all' ? (
        <div className="flex items-center justify-between rounded-md border border-dashed border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
          <span className="font-mono">{emptyBeds.map(b => b.bedName).join(' / ')}</span>
          <span>{t(`空床 ${emptyBeds.length} 张`, `${emptyBeds.length} free`)}</span>
        </div>
      ) : null}

      {filteredAdmissions.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {admissions.length === 0 ? t('暂无住院患者', 'No admissions') : t('当前筛选下无匹配患者', 'No matching inpatients')}
        </p>
      ) : null}
    </div>
  )
}
