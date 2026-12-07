import type { SessionContext } from '@clinmesh/contracts/his'
import type {
  VirtualPatientCase,
  VirtualPatientOrigin,
  VirtualPatientReadiness,
} from '@clinmesh/contracts/virtual-patient'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@clinmesh/ui/components/empty'
import { Input } from '@clinmesh/ui/components/input'
import { Progress } from '@clinmesh/ui/components/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { cn } from '@clinmesh/ui/lib/utils'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CircleAlertIcon,
  SearchIcon,
  ShieldAlertIcon,
  SparklesIcon,
  Trash2Icon,
  UsersIcon,
  Wand2Icon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { getWorkspaceErrorMessage } from '../../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../../shell/workspace-i18n.ts'
import {
  bootstrapStarterVirtualPatients,
  deleteVirtualPatient,
  getVirtualPatient,
  listVirtualPatients,
  virtualPatientKeys,
  type VirtualPatientListFilters,
} from './api.ts'
import { VirtualPatientDetailTabs } from './virtual-patient-detail-tabs.tsx'
import { VirtualPatientImportDialog } from './virtual-patient-import-dialog.tsx'

type CoverageFilterValue = 'all' | 'complete' | 'partial' | 'incomplete'

function originLabel(origin: VirtualPatientOrigin, zh: boolean): string {
  if (origin === 'open-dataset') return zh ? '开源数据集' : 'Open dataset'
  if (origin === 'deidentified-real') return zh ? '去标识化真实' : 'De-identified real'
  return zh ? '原创合成' : 'Authored synthetic'
}

function readinessLabel(readiness: VirtualPatientReadiness, zh: boolean): string {
  if (readiness === 'ready') return zh ? '已就绪' : 'Ready'
  if (readiness === 'needs-review') return zh ? '待复核' : 'Needs review'
  return zh ? '草稿' : 'Draft'
}

function isCoverageFilter(value: string): value is CoverageFilterValue {
  return value === 'all' || value === 'complete' || value === 'partial' || value === 'incomplete'
}

export function VirtualPatientStudio({
  locale,
  onOpenClassicPreparation,
  session,
}: {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly onOpenClassicPreparation?: (() => void) | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isAdmin = session.actor.roleCode === 'administrator'
  const queryClient = useQueryClient()

  const [originFilter, setOriginFilter] = useState<'all' | VirtualPatientOrigin>('all')
  const [readinessFilter, setReadinessFilter] = useState<'all' | VirtualPatientReadiness>('all')
  const [coverageFilter, setCoverageFilter] = useState<CoverageFilterValue>('all')
  const [specialtyFilter, setSpecialtyFilter] = useState<string>('')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
  const [importOpen, setImportOpen] = useState(false)

  const filters: VirtualPatientListFilters = useMemo(() => ({
    ...(originFilter === 'all' ? {} : { origin: originFilter }),
    ...(readinessFilter === 'all' ? {} : { readiness: readinessFilter }),
    ...(coverageFilter === 'complete'
      ? { minCoverage: 80 }
      : coverageFilter === 'partial'
        ? { minCoverage: 40, maxCoverage: 79 }
        : coverageFilter === 'incomplete'
          ? { maxCoverage: 39 }
          : {}),
    ...(specialtyFilter.length > 0 ? { specialty: specialtyFilter } : {}),
    ...(searchQuery.trim().length > 0 ? { q: searchQuery.trim() } : {}),
  }), [originFilter, readinessFilter, coverageFilter, specialtyFilter, searchQuery])

  const listQuery = useQuery({
    queryKey: virtualPatientKeys.list(filters),
    queryFn: ({ signal }) => listVirtualPatients(filters, signal),
    placeholderData: previous => previous,
  })

  const items = listQuery.data?.items ?? []
  const effectiveSelectedId = useMemo(() => {
    if (selectedId !== undefined && items.some(item => item.id === selectedId)) {
      return selectedId
    }
    return items[0]?.id
  }, [items, selectedId])

  const detailQuery = useQuery({
    enabled: effectiveSelectedId !== undefined,
    queryKey: virtualPatientKeys.detail(effectiveSelectedId ?? 'none'),
    queryFn: ({ signal }) => {
      if (effectiveSelectedId === undefined) {
        return Promise.reject(new Error('No virtual patient selected'))
      }
      return getVirtualPatient(effectiveSelectedId, signal)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteVirtualPatient(id),
    onSuccess: async (_res, deletedId) => {
      if (selectedId === deletedId) setSelectedId(undefined)
      await queryClient.invalidateQueries({ queryKey: virtualPatientKeys.all })
    },
  })

  const bootstrapStartersMutation = useMutation({
    mutationFn: () => bootstrapStarterVirtualPatients(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: virtualPatientKeys.all })
    },
  })

  const availableSpecialties = useMemo(() => {
    const tags = new Set<string>()
    for (const item of items) {
      for (const tag of item.specialtyTags) {
        tags.add(tag)
      }
    }
    if (specialtyFilter.length > 0) tags.add(specialtyFilter)
    return [...tags].toSorted()
  }, [items, specialtyFilter])

  const handleCreated = async (created: VirtualPatientCase) => {
    setSelectedId(created.id)
    queryClient.setQueryData(virtualPatientKeys.detail(created.id), created)
    await queryClient.invalidateQueries({ queryKey: virtualPatientKeys.all })
  }

  const handleUpdated = async (updated: VirtualPatientCase) => {
    queryClient.setQueryData(virtualPatientKeys.detail(updated.id), updated)
    await queryClient.invalidateQueries({ queryKey: virtualPatientKeys.all })
  }

  return (
    <div className="grid gap-4 p-4">
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
        <div className="grid gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">
              {zh ? '虚拟患者与合成数据管理工作台' : 'Virtual Patient & Synthetic Data Studio'}
            </h2>
            <Badge variant="info">
              {zh ? 'simulated / mixed · 禁入 observed 科研队列' : 'simulated / mixed · non-observed'}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {zh
              ? '三段式虚拟患者引擎：真实开源临床骨架（observed） + 确定性中文本土化身份（990000） + Persona 防泄漏校验与分阶段 Case Truth。'
              : '3-part virtual patient engine: clinical backbone + deterministic CN localization + leak-guarded Persona & staged Case Truth.'}
          </p>
        </div>

        {isAdmin ? (
          <Button onClick={() => setImportOpen(true)} size="sm" type="button">
            <Wand2Icon data-icon="inline-start" />
            {zh ? '导入外部病例 & 智能本土化起草' : 'Import External Case & Draft Assist'}
          </Button>
        ) : null}
      </header>

      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]">
        {/* Left Master List */}
        <aside className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-lg border bg-card p-3">
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
            <Input
              aria-label={zh ? '搜索虚拟患者' : 'Search virtual patients'}
              className="pl-8"
              onChange={event => setSearchQuery(event.target.value)}
              placeholder={zh ? '搜索标题、姓名、MRN 或主诉...' : 'Search title, name, MRN, complaint...'}
              value={searchQuery}
            />
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <Select
              onValueChange={(value) => {
                if (
                  value === 'all'
                  || value === 'authored-synthetic'
                  || value === 'open-dataset'
                  || value === 'deidentified-real'
                ) {
                  setOriginFilter(value)
                }
              }}
              value={originFilter}
            >
              <SelectTrigger aria-label={zh ? '按来源筛选' : 'Filter by origin'} className="w-full" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{zh ? '全部来源' : 'All origins'}</SelectItem>
                <SelectItem value="open-dataset">{zh ? '开源数据集' : 'Open dataset'}</SelectItem>
                <SelectItem value="authored-synthetic">{zh ? '原创合成' : 'Authored synthetic'}</SelectItem>
                <SelectItem value="deidentified-real">{zh ? '去标识化真实' : 'De-identified real'}</SelectItem>
              </SelectContent>
            </Select>

            <Select
              onValueChange={(value) => {
                if (value === 'all' || value === 'ready' || value === 'needs-review' || value === 'draft') {
                  setReadinessFilter(value)
                }
              }}
              value={readinessFilter}
            >
              <SelectTrigger aria-label={zh ? '按就绪度筛选' : 'Filter by readiness'} className="w-full" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{zh ? '全部状态' : 'All statuses'}</SelectItem>
                <SelectItem value="ready">{zh ? '已就绪' : 'Ready'}</SelectItem>
                <SelectItem value="needs-review">{zh ? '待复核' : 'Needs review'}</SelectItem>
                <SelectItem value="draft">{zh ? '草稿' : 'Draft'}</SelectItem>
              </SelectContent>
            </Select>

            <Select
              onValueChange={(value) => {
                if (value !== null && isCoverageFilter(value)) {
                  setCoverageFilter(value)
                }
              }}
              value={coverageFilter}
            >
              <SelectTrigger
                aria-label={zh ? '按覆盖完整度筛选' : 'Filter by coverage'}
                className="w-full sm:col-span-2"
                size="sm"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{zh ? '全部覆盖度' : 'All coverage levels'}</SelectItem>
                <SelectItem value="complete">{zh ? '完整 ≥80%' : 'Complete >=80%'}</SelectItem>
                <SelectItem value="partial">{zh ? '部分 40-79%' : 'Partial 40-79%'}</SelectItem>
                <SelectItem value="incomplete">{zh ? '待补全 <40%' : 'Incomplete <40%'}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {availableSpecialties.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              <Button
                onClick={() => setSpecialtyFilter('')}
                size="xs"
                type="button"
                variant={specialtyFilter === '' ? 'secondary' : 'ghost'}
              >
                {zh ? '全部专科' : 'All specialties'}
              </Button>
              {availableSpecialties.map(tag => (
                <Button
                  key={tag}
                  onClick={() => setSpecialtyFilter(current => current === tag ? '' : tag)}
                  size="xs"
                  type="button"
                  variant={specialtyFilter === tag ? 'default' : 'outline'}
                >
                  {tag}
                </Button>
              ))}
            </div>
          ) : null}

          <div className="border-t pt-2">
            {listQuery.isPending ? (
              <div className="grid gap-2">
                <Skeleton className="h-24 w-full" />
                <Skeleton className="h-24 w-full" />
              </div>
            ) : listQuery.isError ? (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertTitle>{zh ? '无法加载虚拟患者列表' : 'Failed to load virtual patients'}</AlertTitle>
                <AlertDescription className="text-xs">
                  {getWorkspaceErrorMessage(listQuery.error, getWorkspaceMessages(locale))}
                </AlertDescription>
              </Alert>
            ) : items.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <UsersIcon />
                  </EmptyMedia>
                  <EmptyTitle>{zh ? '暂无虚拟患者' : 'No virtual patients yet'}</EmptyTitle>
                  <EmptyDescription>
                    {zh
                      ? '点击右上角“导入外部病例 & 智能本土化起草”快速从 MIMIC-IV 或 PMC-Patients 创建三段式虚拟患者。'
                      : 'Use Import & Draft Assist to localize an open-dataset clinical backbone.'}
                  </EmptyDescription>
                </EmptyHeader>
                {isAdmin ? (
                  <EmptyContent className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      data-testid="bootstrap-starter-virtual-patients-btn"
                      disabled={bootstrapStartersMutation.isPending}
                      onClick={() => bootstrapStartersMutation.mutate()}
                      size="sm"
                      type="button"
                    >
                      <SparklesIcon data-icon="inline-start" />
                      {bootstrapStartersMutation.isPending
                        ? (zh ? '载入中…' : 'Loading…')
                        : (zh ? '一键载入 3 例示范虚拟患者' : 'Load 3 Starter Patients')}
                    </Button>
                    <Button onClick={() => setImportOpen(true)} size="sm" type="button" variant="outline">
                      <Wand2Icon data-icon="inline-start" />
                      {zh ? '智能起草自定义病例' : 'Import & Draft Custom'}
                    </Button>
                  </EmptyContent>
                ) : null}
              </Empty>
            ) : (
              <ul className="flex min-w-0 flex-col gap-2">
                {items.map((item) => {
                  const isSelected = item.id === effectiveSelectedId
                  return (
                    <li
                      aria-current={isSelected ? 'true' : undefined}
                      className={cn(
                        'flex min-w-0 flex-col gap-2 overflow-hidden rounded-lg border p-3 transition-colors',
                        isSelected ? 'border-primary bg-muted/50' : 'border-border bg-card',
                      )}
                      key={item.id}
                    >
                      <Button
                        aria-pressed={isSelected}
                        className="flex h-auto w-full min-w-0 flex-col items-stretch gap-2 overflow-hidden p-0 text-left font-normal whitespace-normal hover:bg-transparent"
                        onClick={() => {
                          deleteMutation.reset()
                          setSelectedId(item.id)
                        }}
                        type="button"
                        variant="ghost"
                      >
                        <span className="flex w-full min-w-0 items-start justify-between gap-2">
                          <span className="min-w-0 flex-1">
                            <span className="line-clamp-2 block text-sm leading-snug font-semibold text-foreground">{item.title}</span>
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                              {item.displayName} · {item.sex === 'male' ? (zh ? '男' : 'M') : (zh ? '女' : 'F')} {item.ageYears}{zh ? '岁' : 'y'} · <span className="font-mono">{item.mrn}</span>
                            </span>
                          </span>
                          {item.personaLeaks ? (
                            <Badge className="shrink-0" variant="destructive">
                              <ShieldAlertIcon className="size-3" />
                              {zh ? '泄露警告' : 'Leak'}
                            </Badge>
                          ) : null}
                        </span>

                        <span className="flex w-full min-w-0 flex-wrap items-center gap-1.5">
                          <Badge variant={item.nature === 'mixed' ? 'info' : 'secondary'}>
                            {item.nature}
                          </Badge>
                          <Badge variant="outline">{originLabel(item.origin, zh)}</Badge>
                          <Badge variant={item.readiness === 'ready' ? 'success' : item.readiness === 'needs-review' ? 'warning' : 'outline'}>
                            {readinessLabel(item.readiness, zh)}
                          </Badge>
                        </span>
                      </Button>

                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span>{zh ? '覆盖完整度' : 'Coverage'}</span>
                          <span className="shrink-0 tabular-nums">{item.coverageScore}%</span>
                        </div>
                        <Progress aria-label={zh ? '覆盖完整度' : 'Coverage'} className="w-full min-w-0" value={item.coverageScore} />
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </aside>

        {/* Right Detail Panel */}
        <main className="min-w-0 rounded-lg border bg-card p-4">
          {effectiveSelectedId === undefined ? (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{zh ? '请选择或创建虚拟患者' : 'Select or create a virtual patient'}</EmptyTitle>
                <EmptyDescription>
                  {zh
                    ? '从左侧列表选择任意虚拟患者，即可查看三段式临床骨架、中文本土化身份、防泄漏 Persona 与折叠 Case Truth。'
                    : 'Choose a virtual patient from the master list to inspect and edit its 3-part definition.'}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : detailQuery.isPending ? (
            <div className="grid gap-3">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-64 w-full" />
            </div>
          ) : detailQuery.isError ? (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{zh ? '详情加载失败' : 'Failed to load virtual patient details'}</AlertTitle>
              <AlertDescription>
                {getWorkspaceErrorMessage(detailQuery.error, getWorkspaceMessages(locale))}
              </AlertDescription>
            </Alert>
          ) : (
            <div className="grid gap-4">
              {deleteMutation.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon />
                  <AlertTitle>{zh ? '删除虚拟患者失败' : 'Failed to delete virtual patient'}</AlertTitle>
                  <AlertDescription>
                    {getWorkspaceErrorMessage(deleteMutation.error, getWorkspaceMessages(locale))}
                  </AlertDescription>
                </Alert>
              ) : null}

              <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-semibold">{detailQuery.data.title}</h3>
                    <Badge variant={detailQuery.data.nature === 'mixed' ? 'info' : 'secondary'}>
                      {detailQuery.data.nature}
                    </Badge>
                    <Badge variant="outline">v{detailQuery.data.version}</Badge>
                    {detailQuery.data.backbone.specialtyTags.map(tag => (
                      <Badge key={tag} variant="outline">{tag}</Badge>
                    ))}
                  </div>
                  {detailQuery.data.description !== undefined ? (
                    <p className="mt-1 text-xs text-muted-foreground">{detailQuery.data.description}</p>
                  ) : null}
                </div>
                {isAdmin ? (
                  <Button
                    data-agent-confirm=""
                    disabled={deleteMutation.isPending}
                    onClick={() => deleteMutation.mutate(detailQuery.data.id)}
                    size="sm"
                    type="button"
                    variant="destructive"
                  >
                    <Trash2Icon data-icon="inline-start" />
                    {zh ? '删除虚拟患者' : 'Delete'}
                  </Button>
                ) : null}
              </div>

              <VirtualPatientDetailTabs
                detail={detailQuery.data}
                isAdmin={isAdmin}
                locale={locale}
                onOpenClassicPreparation={onOpenClassicPreparation}
                onUpdated={updated => { void handleUpdated(updated) }}
              />
            </div>
          )}
        </main>
      </div>

      {isAdmin ? (
        <VirtualPatientImportDialog
          locale={locale}
          onCreated={created => { void handleCreated(created) }}
          onOpenChange={setImportOpen}
          open={importOpen}
        />
      ) : null}
    </div>
  )
}
