import type { InpatientAdmission, inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import type {
  InpatientWardBedMonitoringItem,
  InpatientWardMonitoringOverview,
} from '@clinmesh/contracts/inpatient-monitoring'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowDownWideNarrowIcon,
  ArrowUpDownIcon,
  ArrowUpNarrowWideIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { z } from 'zod'
import { inpatientCareDay } from '../../shell/inpatient-scope.ts'
import { InpatientNumberTail } from '../../shell/inpatient-number.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InpatientFundingBadge } from '../billing-drg/index.ts'
import { mewsBadgeClass, nursingLevelLabel } from './inpatient-monitoring-labels.ts'
import { inpatientStatus } from './inpatient-patient-workspace.tsx'
import {
  bedTodoScore,
  describeQueueSortDir,
  NURSING_LEVEL_RANK,
  queueSortOptions,
  RISK_TIER_RANK,
  useInpatientQueueSortStore,
  type QueueSortDir,
  type QueueSortKey,
} from './inpatient-queue-sort.ts'

export type { QueueSortDir, QueueSortKey }

type QueueFilter = 'all' | 'high' | 'todo'

function admissionTodoScore(
  item: InpatientAdmission,
  bed: InpatientWardBedMonitoringItem | undefined,
): number {
  let score = bedTodoScore(bed)
  if (item.financialStatus === 'settled' && item.recordStatus === 'open') {
    score += 1
  }
  return score
}

function parseAdmissionTimestamp(item: InpatientAdmission): number {
  const ts = Date.parse(item.admittedAt ?? item.registeredAt)
  return Number.isNaN(ts) ? 0 : ts
}

/** 医生站左栏临床患者队列：支持风险/待办筛选与多维度排序，展示床位、主诊断、MEWS 与生命体征摘要。 */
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
  const sortKey = useInpatientQueueSortStore(state => state.key)
  const sortDir = useInpatientQueueSortStore(state => state.dir)
  const setSortKey = useInpatientQueueSortStore(state => state.setSortKey)
  const toggleSortDir = useInpatientQueueSortStore(state => state.toggleSortDir)
  const hydrateFromStorage = useInpatientQueueSortStore(state => state.hydrateFromStorage)

  useEffect(() => {
    hydrateFromStorage()
  }, [hydrateFromStorage])

  const sortState = useMemo(() => ({ dir: sortDir, key: sortKey }), [sortDir, sortKey])
  const handleSortKeyChange = setSortKey
  const handleToggleSortDir = toggleSortDir

  const bedByAdmissionId = useMemo(() => {
    const map = new Map<string, InpatientWardBedMonitoringItem>()
    for (const bed of wardMonitoring?.beds ?? []) {
      if (bed.occupied && bed.admissionId) map.set(bed.admissionId, bed)
    }
    return map
  }, [wardMonitoring])

  const patientAdmissionCount = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of admissions) {
      counts.set(item.patientId, (counts.get(item.patientId) ?? 0) + 1)
    }
    return counts
  }, [admissions])

  const catalogBedNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const bed of catalog?.beds ?? []) {
      map.set(bed.id, bed.name)
    }
    return map
  }, [catalog])

  const emptyBeds = useMemo(
    () => (wardMonitoring?.beds ?? [])
      .filter(bed => !bed.occupied)
      .sort((a, b) => a.bedName.localeCompare(b.bedName, 'zh-CN', { numeric: true })),
    [wardMonitoring],
  )

  const sortedFilteredAdmissions = useMemo(() => {
    const filtered = filter === 'all'
      ? [...admissions]
      : admissions.filter((item) => {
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

    const resolveBedName = (item: InpatientAdmission): string | undefined =>
      bedByAdmissionId.get(item.id)?.bedName
      ?? catalogBedNameById.get(item.bedId ?? item.lastBedId ?? '')

    const compareBedAsc = (a: InpatientAdmission, b: InpatientAdmission): number => {
      const bedA = resolveBedName(a)
      const bedB = resolveBedName(b)
      if (!bedA && !bedB) return 0
      if (!bedA) return 1
      if (!bedB) return -1
      return bedA.localeCompare(bedB, 'zh-CN', { numeric: true })
    }

    const compareRiskHighFirst = (a: InpatientAdmission, b: InpatientAdmission): number => {
      const bedA = bedByAdmissionId.get(a.id)
      const bedB = bedByAdmissionId.get(b.id)
      const tierA = bedA ? RISK_TIER_RANK[bedA.riskTier] : 5
      const tierB = bedB ? RISK_TIER_RANK[bedB.riskTier] : 5
      if (tierA !== tierB) return tierA - tierB
      const mewsDiff = (bedB?.latestMews?.total ?? -1) - (bedA?.latestMews?.total ?? -1)
      if (mewsDiff !== 0) return mewsDiff
      return admissionTodoScore(b, bedB) - admissionTodoScore(a, bedA)
    }

    const compareFallback = (a: InpatientAdmission, b: InpatientAdmission): number => {
      const bedCmp = compareBedAsc(a, b)
      if (bedCmp !== 0) return bedCmp
      const tsCmp = parseAdmissionTimestamp(a) - parseAdmissionTimestamp(b)
      if (tsCmp !== 0) return tsCmp
      return a.id.localeCompare(b.id)
    }

    const { dir, key } = sortState
    filtered.sort((a, b) => {
      let primary = 0
      if (key === 'bed') {
        const bedA = resolveBedName(a)
        const bedB = resolveBedName(b)
        if (!bedA && !bedB) primary = 0
        else if (!bedA) return 1
        else if (!bedB) return -1
        else primary = bedA.localeCompare(bedB, 'zh-CN', { numeric: true }) * (dir === 'asc' ? 1 : -1)
      } else if (key === 'todo') {
        const scoreA = admissionTodoScore(a, bedByAdmissionId.get(a.id))
        const scoreB = admissionTodoScore(b, bedByAdmissionId.get(b.id))
        primary = (scoreB - scoreA) * (dir === 'desc' ? 1 : -1)
        if (primary === 0) primary = compareRiskHighFirst(a, b)
      } else if (key === 'nursing') {
        const levelA = bedByAdmissionId.get(a.id)?.currentNursingLevel ?? null
        const levelB = bedByAdmissionId.get(b.id)?.currentNursingLevel ?? null
        if (!levelA && !levelB) primary = 0
        else if (!levelA) return 1
        else if (!levelB) return -1
        else primary = (NURSING_LEVEL_RANK[levelA] - NURSING_LEVEL_RANK[levelB]) * (dir === 'desc' ? 1 : -1)
        if (primary === 0) primary = compareRiskHighFirst(a, b)
      } else if (key === 'admitted') {
        const tsDiff = parseAdmissionTimestamp(b) - parseAdmissionTimestamp(a)
        primary = tsDiff * (dir === 'desc' ? 1 : -1)
      } else {
        const bedA = bedByAdmissionId.get(a.id)
        const bedB = bedByAdmissionId.get(b.id)
        if (!bedA && !bedB) primary = 0
        else if (!bedA) return 1
        else if (!bedB) return -1
        else primary = compareRiskHighFirst(a, b) * (dir === 'desc' ? 1 : -1)
      }
      return primary !== 0 ? primary : compareFallback(a, b)
    })

    return filtered
  }, [admissions, bedByAdmissionId, catalogBedNameById, filter, sortState])

  const sortOptions = useMemo(() => queueSortOptions(zh), [zh])
  const sortDirToggleLabel = describeQueueSortDir(sortState.key, sortState.dir, zh)

  const stageHint = (item: InpatientAdmission): string | undefined => {
    if (item.recordStatus === 'archived') return undefined
    if (item.status === 'registered') return t('等病区护士分床', 'Awaiting ward nurse bed assignment')
    if (item.recordStatus === 'reviewed') return t('等病案人员归档', 'Waiting for medical records to archive')
    if (item.financialStatus === 'settled' && item.recordStatus === 'open') return t('等你提交病案首页', 'Your turn: submit medical record')
    if (item.status === 'departed' && item.financialStatus === 'open') return t('等收费员结算', 'Awaiting cashier settlement')
    return undefined
  }

  return (
    <div className="flex flex-col gap-2">
      {/* Queue Risk/Todo Filter & Multi-Mode Sort Bar */}
      {admissions.length > 1 ? (
        <div className="flex flex-col gap-1.5">
          {wardMonitoring ? (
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

          <div className="flex items-center gap-1" data-testid="inpatient-queue-sort-bar">
            <Select
              items={sortOptions}
              value={sortState.key}
              onValueChange={(next) => {
                if (next === 'risk' || next === 'bed' || next === 'todo' || next === 'nursing' || next === 'admitted') {
                  handleSortKeyChange(next)
                }
              }}
            >
              <SelectTrigger
                aria-label={t('选择患者队列排序方式', 'Sort inpatient queue')}
                className="min-w-0 flex-1 bg-card px-2 text-[11px]"
                data-sort-key={sortState.key}
                data-testid="inpatient-queue-sort-select"
                size="sm"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <ArrowUpDownIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                  <SelectValue className="truncate" />
                </span>
              </SelectTrigger>
              <SelectContent align="start" alignItemWithTrigger={false}>
                <SelectGroup>
                  {sortOptions.map(option => (
                    <SelectItem key={option.value} className="text-xs" value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>

            <Button
              aria-label={sortDirToggleLabel}
              className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
              data-sort-dir={sortState.dir}
              data-testid="inpatient-queue-sort-dir"
              size="icon-xs"
              title={sortDirToggleLabel}
              type="button"
              variant="outline"
              onClick={handleToggleSortDir}
            >
              {sortState.dir === 'asc'
                ? <ArrowUpNarrowWideIcon aria-hidden="true" className="size-3.5" />
                : <ArrowDownWideNarrowIcon aria-hidden="true" className="size-3.5" />}
            </Button>
          </div>
        </div>
      ) : null}

      <ul data-inpatient-queue-items className="flex flex-col gap-1.5">
        {sortedFilteredAdmissions.map((item) => {
          const current = item.id === viewedId
          const multipleForPatient = (patientAdmissionCount.get(item.patientId) ?? 0) > 1
          const bedInfo = bedByAdmissionId.get(item.id)
          const ward = catalog?.wards.find(entry => entry.id === item.wardId)?.name
          const bed = bedInfo?.bedName ?? catalogBedNameById.get(item.bedId ?? item.lastBedId ?? '')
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
          const label = multipleForPatient
            ? (zh ? `查看${item.patientName}（${item.inpatientNumber}）` : `View ${item.patientName} (${item.inpatientNumber})`)
            : `${t('查看', 'View ')}${item.patientName}`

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
            <li key={item.id} data-admission-id={item.id}>
              <Button
                aria-current={current ? 'true' : undefined}
                aria-label={label}
                className={cn(
                  'h-auto w-full flex-col items-stretch justify-start gap-1 rounded-lg border px-2.5 py-2 text-start font-normal whitespace-normal focus-visible:ring-2 focus-visible:ring-ring',
                  riskBorder,
                  current ? 'border-info/55 bg-accent' : 'border-border/80 bg-card hover:bg-accent/60',
                )}
                data-agent-selection={item.id}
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
                      ? <>{hint ?? t('等病区护士分床', 'Awaiting ward nurse bed assignment')}{multipleForPatient ? <> · <InpatientNumberTail locale={locale} number={item.inpatientNumber} /></> : null}</>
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
                          {multipleForPatient ? <> · <InpatientNumberTail locale={locale} number={item.inpatientNumber} /></> : null}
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

      {sortedFilteredAdmissions.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {admissions.length === 0 ? t('暂无住院患者', 'No admissions') : t('当前筛选下无匹配患者', 'No matching inpatients')}
        </p>
      ) : null}
    </div>
  )
}
