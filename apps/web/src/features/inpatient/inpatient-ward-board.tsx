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
import { Input } from '@clinmesh/ui/components/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@clinmesh/ui/components/table'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowDownWideNarrowIcon,
  ArrowRightIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ArrowUpNarrowWideIcon,
  BedDoubleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Grid3X3Icon,
  HeartPulseIcon,
  LayoutGridIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  StethoscopeIcon,
  Table2Icon,
  XIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { z } from 'zod'
import { inpatientCareDay } from '../../shell/inpatient-scope.ts'
import { patientAge } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceModeSwitch } from '../../shell/workspace-mode.tsx'
import {
  mewsBadgeClass,
  mewsRiskLabel,
  nursingLevelLabel,
} from './inpatient-monitoring-labels.ts'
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

type WardFilter = 'all' | 'high' | 'todo' | 'perioperative'
type WardViewMode = 'detailed' | 'compact' | 'table'
type WardTableSortKey = QueueSortKey | 'netBalance'

const WARD_VIEW_STORAGE_KEY = 'clinmesh.inpatient.ward-board-view.v1'
const EMPTY_BEDS_COLLAPSED_LIMIT = 8

function readStoredWardView(): WardViewMode | null {
  try {
    const raw = window.localStorage.getItem(WARD_VIEW_STORAGE_KEY)
    if (raw === 'detailed' || raw === 'compact' || raw === 'table') return raw
  } catch {
    // Ignore storage access errors in restricted browsers.
  }
  return null
}

function writeStoredWardView(mode: WardViewMode): void {
  try {
    window.localStorage.setItem(WARD_VIEW_STORAGE_KEY, mode)
  } catch {
    // Ignore storage access errors in restricted browsers.
  }
}

interface InpatientWardBoardProps {
  admissions: readonly InpatientAdmission[]
  catalog: z.infer<typeof inpatientCatalogSchema> | undefined
  isPending: boolean
  locale: WorkspaceLocale
  onRefresh: () => void
  onSelectAdmission: (admissionId: string, stage?: InpatientStage) => void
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
  virtualTime,
  wardMonitoring,
}: InpatientWardBoardProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const [filter, setFilter] = useState<WardFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [viewModePref, setViewModePref] = useState<WardViewMode | null>(() => readStoredWardView())
  const sharedSortKey = useInpatientQueueSortStore(state => state.key)
  const sharedSortDir = useInpatientQueueSortStore(state => state.dir)
  const setSharedSortKey = useInpatientQueueSortStore(state => state.setSortKey)
  const toggleSharedSortDir = useInpatientQueueSortStore(state => state.toggleSortDir)
  const hydrateSortFromStorage = useInpatientQueueSortStore(state => state.hydrateFromStorage)
  const [netBalanceSortDir, setNetBalanceSortDir] = useState<QueueSortDir | null>(null)
  const [emptyBedsExpanded, setEmptyBedsExpanded] = useState(false)

  useEffect(() => {
    hydrateSortFromStorage()
  }, [hydrateSortFromStorage])

  const activeSortKey: WardTableSortKey = netBalanceSortDir !== null ? 'netBalance' : sharedSortKey
  const activeSortDir: QueueSortDir = netBalanceSortDir ?? sharedSortDir
  const sortOptions = useMemo(() => queueSortOptions(zh), [zh])
  const sortDirToggleLabel = describeQueueSortDir(sharedSortKey, sharedSortDir, zh)

  const beds = useMemo(
    () => wardMonitoring?.beds ?? buildFallbackBeds(admissions, catalog, virtualTime),
    [admissions, catalog, virtualTime, wardMonitoring],
  )

  const nonOccupiedAdmissions = useMemo(() => {
    const occupiedIds = new Set(beds.filter(b => b.occupied && b.admissionId).map(b => b.admissionId!))
    const query = searchQuery.trim().toLowerCase()
    return admissions.filter((adm) => {
      if (occupiedIds.has(adm.id)) return false
      if (!query) return true
      return adm.patientName.toLowerCase().includes(query)
        || adm.inpatientNumber.toLowerCase().includes(query)
    })
  }, [admissions, beds, searchQuery])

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

  const effectiveViewMode: WardViewMode = viewModePref ?? (summary.occupiedBeds > 8 ? 'compact' : 'detailed')

  const handleViewModeChange = (next: WardViewMode) => {
    setViewModePref(next)
    writeStoredWardView(next)
  }

  const handleToolbarSortKeyChange = (next: QueueSortKey) => {
    setNetBalanceSortDir(null)
    setSharedSortKey(next)
  }

  const handleToolbarToggleSortDir = () => {
    setNetBalanceSortDir(null)
    toggleSharedSortDir()
  }

  const handleToggleTableSort = (key: 'risk' | 'bed' | 'netBalance') => {
    if (key === 'netBalance') {
      setNetBalanceSortDir(prev => (prev === null ? 'desc' : prev === 'desc' ? 'asc' : 'desc'))
      return
    }
    setNetBalanceSortDir(null)
    if (sharedSortKey === key) {
      toggleSharedSortDir()
    } else {
      setSharedSortKey(key)
    }
  }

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

  const normalizedQuery = searchQuery.trim().toLowerCase()

  const { filteredEmptyBeds, filteredOccupiedBeds } = useMemo(() => {
    const occupied = beds.filter(
      (b): b is InpatientWardBedMonitoringItem & { admissionId: string } => b.occupied && b.admissionId !== null,
    )
    const empty = beds
      .filter(b => !b.occupied || b.admissionId === null)
      .sort((a, b) => a.bedName.localeCompare(b.bedName, 'zh-CN', { numeric: true }))

    const matchesSearch = (bed: InpatientWardBedMonitoringItem): boolean => {
      if (normalizedQuery.length === 0) return true
      const haystack = [
        bed.bedName,
        bed.patientName ?? '',
        bed.inpatientNumber ?? '',
        bed.primaryDiagnosisDisplay ?? '',
      ].join(' ').toLowerCase()
      return haystack.includes(normalizedQuery)
    }

    let matchedOccupied = occupied.filter(matchesSearch)
    if (filter === 'high') {
      matchedOccupied = matchedOccupied.filter(b => b.riskTier === 'high')
    } else if (filter === 'todo') {
      matchedOccupied = matchedOccupied.filter(
        b => b.unacknowledgedEscalationCount > 0
          || b.hasStandbyPciDecision
          || b.unacknowledgedReportCount > 0
          || b.pendingSurgeryCount > 0,
      )
    } else if (filter === 'perioperative') {
      matchedOccupied = matchedOccupied.filter(b => b.hasStandbyPciDecision || b.pendingSurgeryCount > 0)
    }

    const compareRiskHighFirst = (a: InpatientWardBedMonitoringItem, b: InpatientWardBedMonitoringItem): number => {
      const tierDiff = RISK_TIER_RANK[a.riskTier] - RISK_TIER_RANK[b.riskTier]
      if (tierDiff !== 0) return tierDiff
      const mewsDiff = (b.latestMews?.total ?? -1) - (a.latestMews?.total ?? -1)
      if (mewsDiff !== 0) return mewsDiff
      return bedTodoScore(b) - bedTodoScore(a)
    }

    const parseAdmittedTs = (bed: InpatientWardBedMonitoringItem): number => {
      const ts = bed.admittedAt ? Date.parse(bed.admittedAt) : Number.NaN
      return Number.isNaN(ts) ? 0 : ts
    }

    matchedOccupied.sort((a, b) => {
      let primary = 0
      if (activeSortKey === 'bed') {
        primary = a.bedName.localeCompare(b.bedName, 'zh-CN', { numeric: true }) * (activeSortDir === 'asc' ? 1 : -1)
      } else if (activeSortKey === 'netBalance') {
        const diff = (b.todayFluidBalance?.netBalanceMl ?? -999_999) - (a.todayFluidBalance?.netBalanceMl ?? -999_999)
        primary = diff * (activeSortDir === 'desc' ? 1 : -1)
      } else if (activeSortKey === 'todo') {
        primary = (bedTodoScore(b) - bedTodoScore(a)) * (activeSortDir === 'desc' ? 1 : -1)
        if (primary === 0) primary = compareRiskHighFirst(a, b)
      } else if (activeSortKey === 'nursing') {
        const levelA = a.currentNursingLevel
        const levelB = b.currentNursingLevel
        if (!levelA && !levelB) primary = 0
        else if (!levelA) return 1
        else if (!levelB) return -1
        else primary = (NURSING_LEVEL_RANK[levelA] - NURSING_LEVEL_RANK[levelB]) * (activeSortDir === 'desc' ? 1 : -1)
        if (primary === 0) primary = compareRiskHighFirst(a, b)
      } else if (activeSortKey === 'admitted') {
        primary = (parseAdmittedTs(b) - parseAdmittedTs(a)) * (activeSortDir === 'desc' ? 1 : -1)
      } else {
        primary = compareRiskHighFirst(a, b) * (activeSortDir === 'desc' ? 1 : -1)
      }
      if (primary !== 0) return primary
      return a.bedName.localeCompare(b.bedName, 'zh-CN', { numeric: true })
    })

    const matchedEmpty = filter === 'all'
      ? (normalizedQuery.length === 0 ? empty : empty.filter(b => b.bedName.toLowerCase().includes(normalizedQuery)))
      : []

    return {
      filteredEmptyBeds: matchedEmpty,
      filteredOccupiedBeds: matchedOccupied,
    }
  }, [activeSortDir, activeSortKey, beds, filter, normalizedQuery])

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
      className="@container/ward-board flex flex-col gap-3.5"
      data-testid="inpatient-ward-board"
    >
      {/* Header & Unified Toolbar (Scalable 4 -> 60 beds) */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {wardTitle} · {t('床位全景监护板', 'Bed telemetry board')}
            </h2>
            <Badge variant="outline" className="tabular-nums text-xs">
              {t(`在床 ${summary.occupiedBeds}/${summary.totalBeds}`, `${summary.occupiedBeds}/${summary.totalBeds} occupied`)}
            </Badge>
            <WorkspaceModeSwitch presentation="select" />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-44 sm:w-52">
              <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label={t('搜索床号、姓名或诊断', 'Search bed, patient, or diagnosis')}
                className="h-8 pr-7 pl-8 text-xs"
                data-testid="ward-board-search"
                placeholder={t('搜床号 / 姓名 / 诊断…', 'Bed, name, diagnosis…')}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
              {searchQuery.length > 0 ? (
                <Button
                  aria-label={t('清空搜索', 'Clear search')}
                  className="absolute top-1/2 right-1 size-6 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                  onClick={() => setSearchQuery('')}
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </Button>
              ) : null}
            </div>

            <ToggleGroup
              aria-label={t('切换病区展示密度', 'Switch ward board layout')}
              data-testid="ward-board-view-toggle"
              data-view-switch=""
              size="sm"
              value={[effectiveViewMode]}
              variant="outline"
              onValueChange={(vals) => {
                const next = vals[0]
                if (next === 'detailed' || next === 'compact' || next === 'table') {
                  handleViewModeChange(next)
                }
              }}
            >
              <ToggleGroupItem aria-label={t('详卡视图', 'Detailed cards')} value="detailed">
                <LayoutGridIcon aria-hidden="true" className="size-3.5" />
                <span>{t('详卡', 'Cards')}</span>
              </ToggleGroupItem>
              <ToggleGroupItem aria-label={t('紧凑床头卡视图', 'Compact grid')} value="compact">
                <Grid3X3Icon aria-hidden="true" className="size-3.5" />
                <span>{t('紧凑', 'Compact')}</span>
              </ToggleGroupItem>
              <ToggleGroupItem aria-label={t('监护表格视图', 'Telemetry table')} value="table">
                <Table2Icon aria-hidden="true" className="size-3.5" />
                <span>{t('表格', 'Table')}</span>
              </ToggleGroupItem>
            </ToggleGroup>

            <Button
              size="sm"
              title={t('刷新病区监护数据', 'Refresh ward telemetry')}
              type="button"
              variant="outline"
              onClick={onRefresh}
            >
              <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              <span>{t('刷新', 'Refresh')}</span>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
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

          <div className="flex flex-wrap items-center gap-2">
            {normalizedQuery.length > 0 || filter !== 'all' ? (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="tabular-nums">
                  {t(`显示 ${filteredOccupiedBeds.length} / ${summary.occupiedBeds} 例`, `Showing ${filteredOccupiedBeds.length} / ${summary.occupiedBeds}`)}
                </span>
                <Button
                  className="h-6 px-2 text-xs"
                  size="xs"
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setFilter('all')
                    setSearchQuery('')
                  }}
                >
                  {t('重置筛选', 'Reset')}
                </Button>
              </div>
            ) : null}

            <div className="flex items-center gap-1" data-testid="ward-board-sort-bar">
              <Select
                items={sortOptions}
                value={sharedSortKey}
                onValueChange={(next) => {
                  if (next === 'risk' || next === 'bed' || next === 'todo' || next === 'nursing' || next === 'admitted') {
                    handleToolbarSortKeyChange(next)
                  }
                }}
              >
                <SelectTrigger
                  aria-label={t('选择病区床位排序方式', 'Sort ward beds')}
                  className="w-32 bg-card px-2 text-xs"
                  data-sort-key={sharedSortKey}
                  data-testid="ward-board-sort-select"
                  size="sm"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <ArrowUpDownIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                    <SelectValue className="truncate" />
                  </span>
                </SelectTrigger>
                <SelectContent align="end" alignItemWithTrigger={false}>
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
                data-sort-dir={sharedSortDir}
                data-testid="ward-board-sort-dir"
                size="icon-xs"
                title={sortDirToggleLabel}
                type="button"
                variant="outline"
                onClick={handleToolbarToggleSortDir}
              >
                {sharedSortDir === 'asc'
                  ? <ArrowUpNarrowWideIcon aria-hidden="true" className="size-3.5" />
                  : <ArrowDownWideNarrowIcon aria-hidden="true" className="size-3.5" />}
              </Button>
            </div>
          </div>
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
                {t(`重点观察 ${summary.watchCount} 例`, `${summary.watchCount} watch`)}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Occupied Bed Telemetry Display (Detailed Cards / Compact Electronic Board / Sortable Table) */}
      {filteredOccupiedBeds.length === 0 ? (
        <Card className="border-dashed py-8 text-center shadow-none">
          <CardContent className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {normalizedQuery.length > 0
                ? t(`未找到匹配「${searchQuery.trim()}」的在床患者。`, `No occupied beds match "${searchQuery.trim()}".`)
                : t('当前筛选条件下暂无符合床位，可切换至「全部床位」查看全病区状态。', 'No beds match this filter. Switch to All to inspect the ward.')}
            </p>
            {(normalizedQuery.length > 0 || filter !== 'all') ? (
              <Button
                size="xs"
                type="button"
                variant="outline"
                onClick={() => {
                  setFilter('all')
                  setSearchQuery('')
                }}
              >
                {t('查看全部在床患者', 'Show all occupied beds')}
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : effectiveViewMode === 'table' ? (
        <div
          className="overflow-hidden rounded-lg border border-border bg-card"
          data-testid="ward-board-table-view"
          data-ward-view="table"
        >
          <Table className="text-xs">
            <TableHeader className="bg-muted/35">
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-9 px-2.5">
                  <Button
                    className="h-6 gap-1 px-1 text-xs font-medium text-foreground"
                    size="xs"
                    type="button"
                    variant="ghost"
                    onClick={() => handleToggleTableSort('bed')}
                  >
                    <span>{t('床号 / 患者', 'Bed / Patient')}</span>
                    {activeSortKey === 'bed'
                      ? (activeSortDir === 'asc' ? <ArrowUpIcon aria-hidden="true" className="size-3" /> : <ArrowDownIcon aria-hidden="true" className="size-3" />)
                      : <ArrowUpDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />}
                  </Button>
                </TableHead>
                <TableHead className="h-9 px-2">{t('主诊断 / 预警', 'Diagnosis & Alerts')}</TableHead>
                <TableHead className="h-9 px-2">
                  <Button
                    className="h-6 gap-1 px-1 text-xs font-medium text-foreground"
                    size="xs"
                    type="button"
                    variant="ghost"
                    onClick={() => handleToggleTableSort('risk')}
                  >
                    <span>MEWS</span>
                    {activeSortKey === 'risk'
                      ? (activeSortDir === 'desc' ? <ArrowDownIcon aria-hidden="true" className="size-3" /> : <ArrowUpIcon aria-hidden="true" className="size-3" />)
                      : <ArrowUpDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />}
                  </Button>
                </TableHead>
                <TableHead className="h-9 px-2">{t('生命体征', 'Vitals')}</TableHead>
                <TableHead className="h-9 px-2">
                  <Button
                    className="h-6 gap-1 px-1 text-xs font-medium text-foreground"
                    size="xs"
                    type="button"
                    variant="ghost"
                    onClick={() => handleToggleTableSort('netBalance')}
                  >
                    <span>{t('24h 净平衡', '24h Net')}</span>
                    {activeSortKey === 'netBalance'
                      ? (activeSortDir === 'desc' ? <ArrowDownIcon aria-hidden="true" className="size-3" /> : <ArrowUpIcon aria-hidden="true" className="size-3" />)
                      : <ArrowUpDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />}
                  </Button>
                </TableHead>
                <TableHead className="h-9 px-2.5 text-right">{t('操作', 'Action')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredOccupiedBeds.map((bed) => {
                const admissionId = bed.admissionId
                const age = bed.patientBirthDate && refDate ? patientAge(bed.patientBirthDate, refDate) : undefined
                const genderText = bed.patientGender === 'female' ? t('女', 'F') : bed.patientGender === 'male' ? t('男', 'M') : null
                const netMl = bed.todayFluidBalance?.netBalanceMl
                const netText = netMl === undefined ? '—' : `${netMl >= 0 ? '+' : ''}${netMl} mL`
                return (
                  <TableRow
                    key={bed.bedId}
                    className={cn('cursor-pointer', riskBorderClass(bed.riskTier))}
                    data-ward-bed-id={bed.bedId}
                    data-ward-bed-risk={bed.riskTier}
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest('button, a')) return
                      onSelectAdmission(admissionId)
                    }}
                  >
                    <TableCell className="px-2.5 py-2">
                      <div className="flex items-center gap-1.5">
                        <Badge variant="outline" className="shrink-0 border-info/40 bg-info/10 px-1.5 font-mono text-[11px] font-semibold text-info">
                          {bed.bedName}
                        </Badge>
                        <Button
                          aria-label={bed.patientName ? `${zh ? '查看' : 'View '}${bed.patientName}` : undefined}
                          className="h-auto p-0 text-xs font-semibold text-foreground hover:bg-transparent hover:text-info"
                          size="xs"
                          type="button"
                          variant="ghost"
                          onClick={() => onSelectAdmission(admissionId)}
                        >
                          {bed.patientName}
                        </Button>
                        <span className="text-[11px] text-muted-foreground tabular-nums">
                          {[genderText, age !== undefined && age >= 0 ? t(`${age}岁`, `${age}y`) : null].filter(Boolean).join('·')}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground tabular-nums">
                        {bed.stayDay !== null ? <span>{t(`第 ${bed.stayDay} 天`, `Day ${bed.stayDay}`)}</span> : null}
                        {bed.currentNursingLevel ? (
                          <span
                            className={cn(
                              bed.currentNursingLevel === 'special' ? 'font-medium text-destructive' : 'text-info',
                            )}
                          >
                            {nursingLevelLabel(bed.currentNursingLevel, locale)}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-52 px-2 py-2 whitespace-normal">
                      <div className="truncate font-medium text-foreground/90" title={bed.primaryDiagnosisDisplay ?? undefined}>
                        {bed.primaryDiagnosisDisplay ?? t('待确诊', 'Pending')}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {bed.hasStandbyPciDecision ? (
                          <Badge variant="outline" className="h-4 border-warning/50 bg-warning/15 px-1 text-[10px] text-warning">
                            {t('待同台 PCI', 'Standby PCI')}
                          </Badge>
                        ) : null}
                        {bed.unacknowledgedEscalationCount > 0 ? (
                          <Badge variant="outline" className="h-4 border-destructive/45 bg-destructive/10 px-1 text-[10px] text-destructive tabular-nums">
                            {t(`升级 ${bed.unacknowledgedEscalationCount}`, `Esc ${bed.unacknowledgedEscalationCount}`)}
                          </Badge>
                        ) : null}
                        {bed.todayFluidBalance?.oliguriaAlert ? (
                          <Badge variant="outline" className="h-4 border-warning/45 bg-warning/10 px-1 text-[10px] text-warning">
                            {t('少尿', 'Oliguria')}
                          </Badge>
                        ) : null}
                        {!bed.hasStandbyPciDecision && bed.unacknowledgedEscalationCount === 0 && !bed.todayFluidBalance?.oliguriaAlert && bed.watchFlags.length === 0 ? (
                          <Badge variant="outline" className="h-4 border-success/40 bg-success/10 px-1 text-[10px] text-success">
                            {t('体征平稳', 'Stable')}
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="px-2 py-2">
                      {bed.latestMews ? (
                        <Badge
                          title={`MEWS ${bed.latestMews.total} · ${mewsRiskLabel(bed.latestMews.riskLevel, locale)}`}
                          variant="outline"
                          className={cn('px-1.5 text-[10px] tabular-nums', mewsBadgeClass(bed.latestMews.riskLevel))}
                        >
                          M{bed.latestMews.total}
                        </Badge>
                      ) : <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className="px-2 py-2 tabular-nums">
                      {bed.latestVital ? (
                        <div className="leading-tight">
                          <div className="text-foreground">
                            {bed.latestVital.bloodPressure.systolicMmHg}/{bed.latestVital.bloodPressure.diastolicMmHg}
                            <span className="ml-1 text-[10px] text-muted-foreground">mmHg</span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px]">
                            <span
                              className={cn(
                                'font-semibold',
                                bed.latestVital.pulseBpm >= 110 || bed.latestVital.pulseBpm <= 45
                                  ? 'text-destructive'
                                  : bed.latestVital.pulseBpm < 55
                                    ? 'text-warning'
                                    : 'text-foreground',
                              )}
                            >
                              HR {bed.latestVital.pulseBpm}
                            </span>
                            <span className="text-muted-foreground">·</span>
                            <span
                              className={cn(
                                'font-semibold',
                                bed.latestVital.oxygenSaturationPct < 90
                                  ? 'text-destructive'
                                  : bed.latestVital.oxygenSaturationPct < 94
                                    ? 'text-warning'
                                    : 'text-foreground',
                              )}
                            >
                              {bed.latestVital.oxygenSaturationPct}%
                            </span>
                          </div>
                        </div>
                      ) : <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className="px-2 py-2 tabular-nums">
                      <span
                        className={cn(
                          'font-medium',
                          bed.todayFluidBalance?.oliguriaAlert || (bed.todayFluidBalance && bed.todayFluidBalance.balanceAlert !== 'none')
                            ? 'text-warning'
                            : 'text-foreground',
                        )}
                      >
                        {netText}
                      </span>
                    </TableCell>
                    <TableCell className="px-2.5 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        {bed.hasStandbyPciDecision ? (
                          <Button
                            className="h-6 border-warning/50 px-2 text-[11px] text-warning hover:bg-warning/10"
                            size="xs"
                            type="button"
                            variant="outline"
                            onClick={() => onSelectAdmission(admissionId, 'surgery')}
                          >
                            {t('手术决策', 'Surgery')}
                          </Button>
                        ) : (
                          <Button
                            className="h-6 px-2 text-[11px]"
                            size="xs"
                            type="button"
                            variant={bed.riskTier === 'high' ? 'destructive' : 'outline'}
                            onClick={() => onSelectAdmission(admissionId, 'monitoring')}
                          >
                            {t('监护', 'Monitor')}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      ) : effectiveViewMode === 'compact' ? (
        <div
          className="grid grid-cols-1 gap-2.5 @[460px]/ward-board:grid-cols-2 @[700px]/ward-board:grid-cols-3 @[960px]/ward-board:grid-cols-4 @[1200px]/ward-board:grid-cols-5"
          data-testid="ward-board-compact-view"
          data-ward-view="compact"
        >
          {filteredOccupiedBeds.map((bed) => {
            const admissionId = bed.admissionId
            const netMl = bed.todayFluidBalance?.netBalanceMl
            const netText = netMl === undefined ? null : `${netMl >= 0 ? '+' : ''}${netMl}`
            return (
              <article
                key={bed.bedId}
                aria-label={`${bed.bedName} ${bed.patientName ?? ''}`}
                className={cn(
                  'flex cursor-pointer flex-col gap-1.5 rounded-lg border border-border bg-card px-2.5 py-2 transition-colors hover:border-info/50 hover:bg-muted/20',
                  riskBorderClass(bed.riskTier),
                )}
                data-ward-bed-id={bed.bedId}
                data-ward-bed-risk={bed.riskTier}
                onClick={(event) => {
                  if ((event.target as HTMLElement).closest('button, a')) return
                  onSelectAdmission(admissionId)
                }}
              >
                {/* Compact Row 1: Bed + Name + MEWS */}
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Badge variant="outline" className="shrink-0 border-info/40 bg-info/10 px-1.5 font-mono text-[11px] font-semibold text-info">
                      {bed.bedName}
                    </Badge>
                    <Button
                      aria-label={bed.patientName ? `${zh ? '查看' : 'View '}${bed.patientName}` : undefined}
                      className="h-auto min-w-0 truncate p-0 text-xs font-semibold text-foreground hover:bg-transparent hover:text-info"
                      size="xs"
                      type="button"
                      variant="ghost"
                      onClick={() => onSelectAdmission(admissionId)}
                    >
                      {bed.patientName}
                    </Button>
                  </div>
                  {bed.latestMews ? (
                    <Badge variant="outline" className={cn('shrink-0 px-1.5 text-[10px] tabular-nums', mewsBadgeClass(bed.latestMews.riskLevel))}>
                      M{bed.latestMews.total}
                    </Badge>
                  ) : null}
                </div>

                {/* Compact Row 2: Diagnosis + Nursing */}
                <div className="flex items-center justify-between gap-1.5 text-[11px]">
                  <span className="min-w-0 truncate text-muted-foreground" title={bed.primaryDiagnosisDisplay ?? undefined}>
                    {bed.primaryDiagnosisDisplay ?? t('待确诊', 'Pending')}
                  </span>
                  {bed.currentNursingLevel ? (
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {nursingLevelLabel(bed.currentNursingLevel, locale)}
                    </span>
                  ) : null}
                </div>

                {/* Compact Row 3: Key Vitals + Alert Status */}
                <div className="flex items-center justify-between gap-1 border-t border-border/60 pt-1.5 text-[11px] tabular-nums">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        'shrink-0 font-medium',
                        bed.latestVital && (bed.latestVital.pulseBpm >= 110 || bed.latestVital.pulseBpm <= 45)
                          ? 'text-destructive'
                          : bed.latestVital && bed.latestVital.pulseBpm < 55
                            ? 'text-warning'
                            : 'text-foreground',
                      )}
                    >
                      HR {bed.latestVital ? bed.latestVital.pulseBpm : '—'}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 font-medium',
                        bed.latestVital && bed.latestVital.oxygenSaturationPct < 90
                          ? 'text-destructive'
                          : bed.latestVital && bed.latestVital.oxygenSaturationPct < 94
                            ? 'text-warning'
                            : 'text-foreground',
                      )}
                    >
                      {bed.latestVital ? `${bed.latestVital.oxygenSaturationPct}%` : '—'}
                    </span>
                    {netText ? (
                      <span
                        className={cn(
                          'truncate text-[10px]',
                          bed.todayFluidBalance?.oliguriaAlert || bed.todayFluidBalance?.balanceAlert !== 'none'
                            ? 'text-warning'
                            : 'text-muted-foreground',
                        )}
                        title={t(`24h 净平衡 ${netText} mL`, `24h net ${netText} mL`)}
                      >
                        {netText}
                      </span>
                    ) : null}
                  </div>
                  {bed.hasStandbyPciDecision ? (
                    <Badge variant="outline" className="shrink-0 border-warning/50 bg-warning/15 px-1 text-[10px] text-warning">
                      {t('待PCI', 'PCI')}
                    </Badge>
                  ) : bed.unacknowledgedEscalationCount > 0 ? (
                    <Badge variant="outline" className="shrink-0 border-destructive/45 bg-destructive/10 px-1 text-[10px] text-destructive">
                      {t(`升级${bed.unacknowledgedEscalationCount}`, `E${bed.unacknowledgedEscalationCount}`)}
                    </Badge>
                  ) : (
                    <span className="shrink-0 text-[10px] text-success">{t('平稳', 'OK')}</span>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      ) : (
        <div
          className="grid grid-cols-1 gap-3 @[680px]/ward-board:grid-cols-2 @[1120px]/ward-board:grid-cols-3"
          data-testid="ward-board-detailed-view"
          data-ward-view="detailed"
        >
          {filteredOccupiedBeds.map((bed) => {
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
                    <Button
                      aria-label={bed.patientName ? `${zh ? '查看' : 'View '}${bed.patientName}` : undefined}
                      className="h-auto min-w-0 truncate p-0 text-sm font-semibold text-foreground hover:bg-transparent hover:text-info"
                      size="xs"
                      type="button"
                      variant="ghost"
                      onClick={() => onSelectAdmission(admissionId)}
                    >
                      {bed.patientName}
                    </Button>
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

                {/* Primary Diagnosis Row */}
                <p className="min-w-0 truncate text-xs font-medium text-foreground/90" title={bed.primaryDiagnosisDisplay ?? undefined}>
                  {bed.primaryDiagnosisDisplay ?? t('待确认住院主诊断', 'Primary diagnosis pending')}
                </p>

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

      {/* Collapsed Empty Beds Footer Capsule Bar (avoids wasting grid space in large wards) */}
      {filteredEmptyBeds.length > 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
          data-testid="ward-empty-beds-bar"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <BedDoubleIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="font-medium text-foreground/85 tabular-nums">
              {t(`空床 ${filteredEmptyBeds.length} 张`, `${filteredEmptyBeds.length} empty bed(s)`)}
            </span>
            {(emptyBedsExpanded ? filteredEmptyBeds : filteredEmptyBeds.slice(0, EMPTY_BEDS_COLLAPSED_LIMIT)).map(bed => (
              <Badge
                key={bed.bedId}
                className="bg-card px-1.5 font-mono text-[11px]"
                data-ward-bed-id={bed.bedId}
                variant="outline"
              >
                {bed.bedName}
              </Badge>
            ))}
            {filteredEmptyBeds.length > EMPTY_BEDS_COLLAPSED_LIMIT ? (
              <Button
                className="h-5 gap-0.5 px-1.5 text-[11px]"
                size="xs"
                type="button"
                variant="ghost"
                onClick={() => setEmptyBedsExpanded(prev => !prev)}
              >
                {emptyBedsExpanded ? (
                  <>
                    <ChevronUpIcon aria-hidden="true" className="size-3" />
                    <span>{t('收起', 'Less')}</span>
                  </>
                ) : (
                  <>
                    <ChevronDownIcon aria-hidden="true" className="size-3" />
                    <span>{t(`展开其余 ${filteredEmptyBeds.length - EMPTY_BEDS_COLLAPSED_LIMIT} 张`, `+${filteredEmptyBeds.length - EMPTY_BEDS_COLLAPSED_LIMIT} more`)}</span>
                  </>
                )}
              </Button>
            ) : null}
          </div>
          <span className="text-[11px]">
            {t('可承接新入院、转科或门诊绿色通道转入', 'Available for admissions or referrals')}
          </span>
        </div>
      ) : null}

      {/* Non-in-bed Admissions (awaiting reception, cleared awaiting record, archived) */}
      {nonOccupiedAdmissions.length > 0 ? (
        <section
          aria-label={t('待入科与离院病案', 'Awaiting reception & post-discharge admissions')}
          className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
          data-testid="ward-non-occupied-admissions"
        >
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-foreground">
              {t(`待入科 / 离院与病案（${nonOccupiedAdmissions.length} 例）`, `Awaiting reception / discharged (${nonOccupiedAdmissions.length})`)}
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {nonOccupiedAdmissions.map((adm) => {
              const statusLabel = adm.recordStatus === 'archived'
                ? t('已归档', 'Archived')
                : adm.recordStatus === 'reviewed'
                  ? t('编码审核通过', 'Coding approved')
                  : adm.status === 'cleared'
                    ? t('已清床 · 待病案', 'Cleared · Record')
                    : adm.status === 'departed'
                      ? (adm.financialStatus === 'settled' ? t('已结算 · 待清床', 'Settled') : t('已出院 · 待结算', 'Departed'))
                      : t('待入科分床', 'Awaiting bed')
              return (
                <Button
                  key={adm.id}
                  aria-label={`${zh ? '查看' : 'View '}${adm.patientName}`}
                  className="h-auto w-full items-center justify-between gap-2 rounded-md border border-border/80 bg-background px-3 py-2 text-start font-normal whitespace-normal hover:bg-accent/50"
                  type="button"
                  variant="ghost"
                  onClick={() => onSelectAdmission(adm.id)}
                >
                  <span className="min-w-0 truncate font-medium text-foreground">{adm.patientName}</span>
                  <Badge variant={adm.recordStatus === 'archived' ? 'outline' : 'secondary'} className="shrink-0 text-[11px]">
                    {statusLabel}
                  </Badge>
                </Button>
              )
            })}
          </div>
        </section>
      ) : null}
    </section>
  )
}
