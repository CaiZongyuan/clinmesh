import {
  formatMedicationFrequency,
  formatMedicationRoute,
  inferReferencePackageUnit,
  medicationQuantityAllowed,
  medicationRegimenDoseAllowed,
  recommendOutpatientPackageQuantity,
} from '@clinmesh/core/medication-safety'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { OrderComposerLayout, OrderComposerFooter, OrderComposerSearch, OrderCatalogCandidate } from '../../shell/order-composer-layout.tsx'
import type {
  CaseLaboratoryCatalogSearch,
  ClinicalCatalog,
  DiagnosisDraftEntry,
  LaboratoryServiceSnapshot,
} from '@clinmesh/contracts/his'
import { prescriptionDraftItemSchema } from '@clinmesh/contracts/his'
import { useDiagnosisComposerDraft } from './diagnosis-draft-storage.ts'
import { diagnosisVerificationOptions, type DiagnosisVerificationStatus } from './diagnosis-verification.tsx'
import type {
  ReferenceConcept,
  ReferenceConceptSnapshot,
  ReferenceDiagnosisCatalogSearch,
  ReferenceMedicationCatalogItem,
  ReferenceMedicationCatalogSearch,
  ReferenceMedicationProduct,
} from '@clinmesh/contracts/reference-data'
import { Alert, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Spinner } from '@clinmesh/ui/components/spinner'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Tabs, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  CircleIcon,
  ListPlusIcon,
  LoaderCircleIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { formatFen } from '../../shell/workspace-format.ts'
import {
  formatMedicationSpec,
  medicationPackageSummary,
  MedicationInsertTriggerButton,
  MedicationPackageInsertSheet,
  type MedicationPackageInsertTarget,
} from '../pharmacy/index.ts'

export { formatMedicationSpec, medicationPackageSummary }
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { DoctorDraftField as Field, useDoctorDraftFieldEdit } from './doctor-draft-fields.tsx'
import { usePrescriptionComposerDraft, type PrescriptionDraftLine } from './prescription-draft-storage.ts'

type TriggerMode = 'add' | 'replace' | 'select'
type PrescriptionCatalog = Extract<ClinicalCatalog, { prescriptionConclusionSupported: true }>
type PrescriptionMedication = PrescriptionCatalog['medications'][number]
export type MedicationCatalogSource = 'local' | 'reference'

export interface ReferenceCatalogSearchModel<Data> {
  data: Data | undefined
  error: Error | null
  isError: boolean
  isFetching: boolean
  isPending: boolean
  onSearch: (query: string, page: number) => void
}

export interface ReferenceCatalogSearches {
  diagnoses: ReferenceCatalogSearchModel<ReferenceDiagnosisCatalogSearch>
  laboratory: ReferenceCatalogSearchModel<CaseLaboratoryCatalogSearch>
  medications: ReferenceCatalogSearchModel<ReferenceMedicationCatalogSearch>
}

const copy = {
  'en-US': {
    addDiagnosis: 'Add diagnosis',
    addMedication: 'Add medication',
    catalogUnavailable: 'The global catalog is unavailable. Use local common items or retry.',
    choose: 'Select',
    chooseDiagnosis: 'Select diagnosis',
    chooseLaboratory: 'Select laboratory item',
    chooseMedication: 'Select medication',
    close: 'Cancel',
    collapseCatalog: 'Collapse catalog',
    expandCatalog: 'Expand catalog',
    confirmDiagnosis: 'Add diagnosis',
    confirmLaboratory: 'Select',
    confirmMedication: 'Add to prescription',
    course: 'Course',
    days: 'days',
    diagnosisDescription: 'Current diagnosis catalog',
    diagnosisDetails: 'Diagnosis details',
    diagnosisNote: 'Diagnosis note',
    diagnosisPlaceholder: 'Name or code (2+ characters)',
    diagnosisRole: 'Diagnosis role',
    diagnosisSearchInput: 'Search diagnosis catalog',
    dose: 'Dose',
    editDiagnosis: 'Edit diagnosis',
    editMedication: 'Edit medication',
    externalPrescriptionNotice: 'National reference medications generate external electronic prescriptions only and are not billed or dispensed at this hospital.',
    frequency: 'Frequency',
    hospitalPharmacyTab: 'Hospital pharmacy',
    laboratoryDescription: 'Current laboratory catalog',
    laboratoryPlaceholder: 'Name or LOINC (2+ characters)',
    laboratorySearchInput: 'Search laboratory catalog',
    localCatalog: 'Local common',
    localMedication: 'Local common medication',
    localPharmacyEmpty: 'No hospital pharmacy medications are currently available.',
    localPharmacyNoCombinable: 'No other hospital pharmacy medications can be combined with the current selection.',
    localPharmacyNoMatch: 'No matching medications in the hospital pharmacy.',
    lockedToLocalReason: 'Issue separately from hospital pharmacy items',
    lockedToReferenceReason: 'Issue separately from national reference items',
    medicationComposerDescription: 'Add medicines continuously and review each order. Finish selecting, then issue the whole prescription once.',
    medicationDescription: 'Current medication product catalog',
    medicationDetails: 'Medication order',
    medicationFieldsError: 'Enter dose, frequency, and route. Course must be 1–30 days and quantity an integer from 1–1000.',
    medicationPlaceholder: 'Generic name, brand, manufacturer, or code',
    medicationSearchInput: 'Search medication catalog',
    medicationSourceLabel: 'Medication catalog source',
    nationalReferenceTab: 'National reference',
    next: 'Next page',
    noResults: 'No matching records',
    previous: 'Previous page',
    primaryDiagnosis: 'Primary diagnosis',
    quantity: 'Quantity',
    replaceDiagnosis: 'Replace diagnosis',
    replaceMedication: 'Replace medication',
    route: 'Route',
    searchDiagnosis: 'Search diagnosis catalog',
    searchLaboratory: 'Search laboratory catalog',
    searchMedication: 'Search medication catalog',
    selectLaboratory: 'Select laboratory item',
    secondaryDiagnosis: 'Secondary diagnosis',
    switchToNationalReference: 'Switch to national reference',
    total: '{total} records',
    updateDiagnosis: 'Save changes',
    updateMedication: 'Save changes',
  },
  'zh-CN': {
    addDiagnosis: '添加诊断',
    addMedication: '添加药品',
    catalogUnavailable: '全局目录暂不可用，可使用本院常用项或重试。',
    choose: '选择',
    chooseDiagnosis: '选择诊断',
    chooseLaboratory: '选择检验项目',
    chooseMedication: '选择药品',
    close: '取消',
    collapseCatalog: '收起目录',
    expandCatalog: '展开目录',
    confirmDiagnosis: '加入诊断',
    confirmLaboratory: '确定选择',
    confirmMedication: '加入处方',
    course: '疗程',
    days: '天',
    diagnosisDescription: '当前疾病诊断目录',
    diagnosisDetails: '诊断信息',
    diagnosisNote: '诊断备注',
    diagnosisPlaceholder: '病名或编码（至少 2 字）',
    diagnosisRole: '诊断类型',
    diagnosisSearchInput: '搜索疾病目录',
    dose: '剂量',
    editDiagnosis: '编辑诊断',
    editMedication: '编辑药品',
    externalPrescriptionNotice: '国家参考目录药品仅生成电子外延处方，不在本院收费与药房发药。',
    frequency: '频次',
    hospitalPharmacyTab: '本院药房',
    laboratoryDescription: '当前检验目录',
    laboratoryPlaceholder: '检验名称或 LOINC（至少 2 字）',
    laboratorySearchInput: '搜索检验目录',
    localCatalog: '本院常用',
    localMedication: '本院常用药',
    localPharmacyEmpty: '当前暂无可用的本院门诊药品。',
    localPharmacyNoCombinable: '当前暂无可与已选药品联用的其他本院药品。',
    localPharmacyNoMatch: '本院药房暂无匹配药品。',
    lockedToLocalReason: '已含本院药房药品，需与本院处方分开开具',
    lockedToReferenceReason: '已含国家参考目录药品，需与外延处方分开开具',
    medicationComposerDescription: '连续选择药品包装并逐药填写，完成选择后核对清单，一次开具整张处方。',
    medicationDescription: '当前药品产品目录',
    medicationDetails: '用药信息',
    medicationFieldsError: '请填写剂量、频次与给药途径，疗程为 1–30 天，数量为 1–1000 的整数。',
    medicationPlaceholder: '通用名、商品名、厂家或编码',
    medicationSearchInput: '搜索药品目录',
    medicationSourceLabel: '药品目录来源',
    nationalReferenceTab: '国家参考目录',
    next: '下一页',
    noResults: '没有匹配记录',
    previous: '上一页',
    primaryDiagnosis: '主诊断',
    quantity: '数量',
    replaceDiagnosis: '更换诊断',
    replaceMedication: '更换药品',
    route: '给药途径',
    searchDiagnosis: '执行疾病目录搜索',
    searchLaboratory: '执行检验目录搜索',
    searchMedication: '执行药品目录搜索',
    selectLaboratory: '选择检验项目',
    secondaryDiagnosis: '次诊断',
    switchToNationalReference: '切换至国家参考目录',
    total: '共 {total} 条',
    updateDiagnosis: '保存修改',
    updateMedication: '保存修改',
  },
} as const

function totalLabel(template: string, total: number): string {
  return template.replace('{total}', String(total))
}

function CatalogSearchForm({
  active,
  allowSingleCharacter = false,
  expansion,
  query,
  input,
  inputLabel,
  label,
  onInputChange,
  onSearch,
  pending,
  placeholder,
}: {
  active: boolean
  allowSingleCharacter?: boolean | undefined
  expansion?: { expanded: boolean; onChange: (expanded: boolean) => void; resultsId: string; locale: WorkspaceLocale } | undefined
  query: string
  input: string
  inputLabel: string
  label: string
  onInputChange: (value: string) => void
  onSearch: () => void
  pending: boolean
  placeholder: string
}) {
  // DSH 宿主运行 React 18.3.1，无 useEffectEvent（19.2 才转正）；用 latest ref 在不加入依赖的情况下调用最新回调。
  const searchLatestRef = useRef(onSearch)
  useEffect(() => {
    searchLatestRef.current = onSearch
  })
  const invalidLength = !allowSingleCharacter && input.trim().length === 1
  useEffect(() => {
    const nextQuery = input.trim()
    if (!active || invalidLength || nextQuery === query) return
    const timer = setTimeout(() => { searchLatestRef.current() }, 300)
    return () => clearTimeout(timer)
  }, [active, input, invalidLength, query])
  const expansionTrigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const trigger = expansionTrigger.current
    if (expansion?.expanded !== false || trigger === null) return
    const root = trigger.getRootNode()
    if (!(root instanceof Document || root instanceof ShadowRoot)) return
    if (root.activeElement !== null && root.getElementById(expansion.resultsId)?.contains(root.activeElement)) trigger.focus()
  }, [expansion?.expanded, expansion?.resultsId])
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!invalidLength) onSearch()
  }
  return (
    <OrderComposerSearch><form className="flex items-center gap-2" onSubmit={submit}>
      <div className="relative flex min-w-0 flex-1 items-center">
        <Input
          aria-label={inputLabel}
          aria-invalid={invalidLength}
          className="min-w-0 flex-1 pr-8"
          onChange={event => onInputChange(event.currentTarget.value)}
          onFocus={() => expansion?.onChange(true)}
          placeholder={placeholder}
          value={input}
        />
        <Button
          aria-label={label}
          className="absolute right-1 top-1/2 size-6 -translate-y-1/2 border-0 bg-transparent text-muted-foreground shadow-none hover:bg-transparent"
          disabled={pending || invalidLength}
          size="icon-sm"
          title={label}
          type="submit"
          variant="ghost"
        >
          {pending ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <SearchIcon className="size-3.5" />}
        </Button>
      </div>
      {expansion === undefined ? null : <Button
        ref={expansionTrigger}
        aria-controls={expansion.resultsId}
        aria-expanded={expansion.expanded}
        aria-label={copy[expansion.locale][expansion.expanded ? 'collapseCatalog' : 'expandCatalog']}
        onClick={() => expansion.onChange(!expansion.expanded)}
        size="icon"
        type="button"
        variant="outline"
      >
        {expansion.expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
      </Button>}
    </form></OrderComposerSearch>
  )
}

function CatalogPagination({
  locale,
  onPageChange,
  page,
  pageSize,
  total,
}: {
  locale: WorkspaceLocale
  onPageChange: (page: number) => void
  page: number
  pageSize: number
  total: number
}) {
  const messages = copy[locale]
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  return (
    <div className="flex shrink-0 items-center justify-between border-t px-3 py-2">
      <span className="text-xs text-muted-foreground">
        {totalLabel(messages.total, total)} · {page}/{pageCount}
      </span>
      <div className="flex gap-1">
        <Button
          aria-label={messages.previous}
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          size="icon-sm"
          title={messages.previous}
          type="button"
          variant="ghost"
        >
          <ChevronLeftIcon />
        </Button>
        <Button
          aria-label={messages.next}
          disabled={page >= pageCount}
          onClick={() => onPageChange(page + 1)}
          size="icon-sm"
          title={messages.next}
          type="button"
          variant="ghost"
        >
          <ChevronRightIcon />
        </Button>
      </div>
    </div>
  )
}

function CatalogTriggerButton({
  catalog,
  disabled,
  label,
  mode,
  onClick,
}: {
  catalog: 'diagnosis' | 'laboratory' | 'medication'
  disabled?: boolean
  label: string
  mode: TriggerMode
  onClick: () => void
}) {
  if (mode === 'replace') {
    return (
      <Button
        data-agent-catalog-trigger={catalog}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        size="icon-sm"
        title={label}
        type="button"
        variant="ghost"
      >
        <PencilIcon />
      </Button>
    )
  }
  return (
    <Button data-agent-catalog-trigger={catalog} disabled={disabled} onClick={onClick} size="sm" type="button" variant="outline">
      {mode === 'add'
        ? <PlusIcon data-icon="inline-start" />
        : <ListPlusIcon data-icon="inline-start" />}
      {label}
    </Button>
  )
}

function SelectionButton({
  disabled,
  label,
  onSelectedChange,
  selected,
}: {
  disabled: boolean
  label: string
  onSelectedChange: (selected: boolean) => void
  selected: boolean
}) {
  return (
    <Button
      aria-label={label}
      aria-pressed={selected}
      className="size-7"
      disabled={disabled}
      onClick={() => onSelectedChange(!selected)}
      onDoubleClick={event => event.stopPropagation()}
      size="icon-sm"
      title={label}
      type="button"
      variant={selected ? 'default' : 'ghost'}
    >
      {selected ? <CheckIcon /> : <CircleIcon />}
    </Button>
  )
}

export interface DiagnosisCatalogSelection {
  catalogItemId: string
  code: string
  display: string
  referenceConcept?: DiagnosisDraftEntry['referenceConcept']
}

export function diagnosisReferenceSnapshot(concept: ReferenceConcept) {
  return {
    code: concept.code,
    display: concept.display,
    id: concept.id,
    sourceLocator: concept.sourceLocator,
    system: concept.system,
    version: concept.version,
  }
}

export function DiagnosisCatalogPicker({
  active = true, collapsible = false, disabled = false, excludedIds, localCatalog, locale, onConfirm, onSearchReset, onSelect, search, selectedId,
}: {
  active?: boolean
  collapsible?: boolean
  disabled?: boolean
  excludedIds: ReadonlySet<string>
  localCatalog: ClinicalCatalog['diagnoses']
  locale: WorkspaceLocale
  onConfirm?: (selection: DiagnosisCatalogSelection) => void
  onSearchReset?: () => void
  onSelect: (selection: DiagnosisCatalogSelection | undefined) => void
  search: ReferenceCatalogSearches['diagnoses']
  selectedId?: string | undefined
}) {
  const messages = copy[locale]
  const [expanded, setExpanded] = useState(false)
  const resultsId = useId()
  const resultsVisible = !collapsible || expanded
  const select = (selection: DiagnosisCatalogSelection | undefined) => {
    onSelect(selection)
    if (selection !== undefined) setExpanded(false)
  }
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const results = search
  const remoteResults = results.data?.items ?? []
  const useLocal = results.isError
    || (query.length === 0 && results.data !== undefined && remoteResults.length === 0)
  const localTerms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const localResults = localCatalog.flatMap(item => {
    const display = locale === 'zh-CN' ? item.nameZh : item.nameEn
    if (!localTerms.every(term => display.toLocaleLowerCase().includes(term)
      || item.code.toLocaleLowerCase().includes(term))) return []
    return [{ catalogItemId: item.id, code: item.code, display }]
  })
  const searchLatestRef = useRef(search.onSearch)
  const searchParamsRef = useRef({ query, page })
  useEffect(() => {
    searchLatestRef.current = search.onSearch
    searchParamsRef.current = { query, page }
  })
  useEffect(() => {
    if (active) searchLatestRef.current(searchParamsRef.current.query, searchParamsRef.current.page)
  }, [active])
  const confirm = (selection: DiagnosisCatalogSelection) => {
    if (!disabled && !results.isFetching && !excludedIds.has(selection.catalogItemId)) onConfirm?.(selection)
  }
  return <section aria-label={locale === 'zh-CN' ? '诊断目录' : 'Diagnosis catalog'} data-agent-catalog="diagnosis" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <CatalogSearchForm
          active={active}
          expansion={collapsible ? { expanded: resultsVisible, onChange: setExpanded, resultsId, locale } : undefined}
          query={query}
          input={input}
          inputLabel={messages.diagnosisSearchInput}
          label={messages.searchDiagnosis}
          onInputChange={setInput}
          onSearch={() => {
            if (collapsible) setExpanded(true)
            setPage(1)
            onSearchReset?.()
            const nextQuery = input.trim()
            setQuery(nextQuery)
            search.onSearch(nextQuery, 1)
          }}
          pending={results.isFetching}
          placeholder={messages.diagnosisPlaceholder}
        />
        <div hidden={!resultsVisible} id={resultsId} className={cn('min-h-0 flex-1 flex-col', resultsVisible ? 'flex' : 'hidden')}>
        {results.isPending ? <div aria-label={locale === 'zh-CN' ? '正在加载疾病目录' : 'Loading diagnosis catalog'} role="status" className="min-h-24 max-h-[12.5rem] px-3 py-2"><Skeleton className="h-24" /></div> : (
          // 行内目录可见高度封顶五条（12.5rem），超出内部滚动；弹窗目录在弹窗可视高度内滚动，撑满左栏。
          <div data-catalog-results="" className={onConfirm === undefined ? (collapsible ? 'max-h-[12.5rem] overflow-y-auto border-y' : 'min-h-0 flex-1 overflow-y-auto border-y') : 'mx-4 min-h-0 flex-1 overflow-auto border'}>
            {results.isError ? (
              <Alert className="m-2"><CircleAlertIcon aria-hidden="true" /><AlertTitle>{messages.catalogUnavailable}</AlertTitle>
                <Button disabled={results.isFetching} onClick={() => search.onSearch(query, page)} size="sm" type="button" variant="outline">{locale === 'zh-CN' ? '重试目录' : 'Retry catalog'}</Button>
              </Alert>
            ) : null}
            {(useLocal ? localResults : remoteResults).length === 0 ? (
              <p className="p-8 text-center text-sm text-muted-foreground">{messages.noResults}</p>
            ) : (
              onConfirm === undefined ? <ul className="flex flex-col gap-0.5 p-1">
                {(useLocal ? localResults : remoteResults).map(item => {
                  const selection: DiagnosisCatalogSelection = 'domain' in item
                    ? { catalogItemId: item.id, code: item.code, display: item.display, referenceConcept: diagnosisReferenceSnapshot(item) }
                    : item
                  const inactive = 'status' in item && item.status !== 'active'
                  const excluded = excludedIds.has(selection.catalogItemId)
                  return <li key={selection.catalogItemId}>
                    <OrderCatalogCandidate label={`${messages.choose} ${selection.display} ${selection.code}`}
                      disabled={disabled || results.isFetching || inactive || excluded} selected={selectedId === selection.catalogItemId}
                      onSelect={() => select(selection)}>
                      <strong className="min-w-0 truncate text-sm" title={selection.display}>{selection.display}</strong>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground" title={useLocal ? undefined : ('system' in item ? item.system : undefined)}>
                        {useLocal ? `${messages.localCatalog} · ` : ''}{selection.code}
                      </span>
                      {excluded || inactive ? <span className="text-xs text-muted-foreground">{excluded ? (locale === 'zh-CN' ? '已添加' : 'Added') : (locale === 'zh-CN' ? '停用' : 'Inactive')}</span> : null}
                    </OrderCatalogCandidate>
                  </li>
                })}
              </ul> : <Table>
                <TableHeader className="sticky top-0 z-10 bg-popover">
                  <TableRow>
                    <TableHead className="w-12"><span className="sr-only">{messages.choose}</span></TableHead>
                    <TableHead>{locale === 'zh-CN' ? '诊断名称' : 'Diagnosis'}</TableHead>
                    <TableHead className="w-44">{locale === 'zh-CN' ? '诊断编码' : 'Code'}</TableHead>
                    <TableHead className="w-24">{locale === 'zh-CN' ? '状态' : 'Status'}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(useLocal ? localResults : remoteResults).map(item => {
                    const selection: DiagnosisCatalogSelection = 'domain' in item
                      ? {
                          catalogItemId: item.id,
                          code: item.code,
                          display: item.display,
                          referenceConcept: diagnosisReferenceSnapshot(item),
                        }
                      : item
                    const inactive = 'status' in item && item.status !== 'active'
                    const excluded = excludedIds.has(selection.catalogItemId)
                    const unavailable = disabled || results.isFetching || inactive || excluded
                    const label = `${messages.choose} ${selection.display} ${selection.code}`
                    return (
                      <TableRow
                        className={cn(unavailable && 'opacity-50', selectedId === selection.catalogItemId && 'bg-muted/70')}
                        key={selection.catalogItemId}
                        onDoubleClick={() => { if (!unavailable) confirm(selection) }}
                      >
                        <TableCell>
                          <SelectionButton
                            disabled={unavailable}
                            label={label}
                            onSelectedChange={next => select(next ? selection : undefined)}
                            selected={selectedId === selection.catalogItemId}
                          />
                        </TableCell>
                        <TableCell className="font-medium">{selection.display}</TableCell>
                        <TableCell className="font-mono text-xs">{selection.code}</TableCell>
                        <TableCell>
                          <Badge variant={unavailable ? 'secondary' : 'outline'}>
                            {excluded
                              ? (locale === 'zh-CN' ? '已添加' : 'Added')
                              : inactive
                                ? (locale === 'zh-CN' ? '停用' : 'Inactive')
                                : useLocal
                                  ? messages.localCatalog
                                  : (locale === 'zh-CN' ? '可选' : 'Active')}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            )}
          </div>
        )}
        {!useLocal && results.data !== undefined ? (
          <CatalogPagination
            locale={locale}
            onPageChange={(nextPage) => {
              setPage(nextPage)
              onSearchReset?.()
              search.onSearch(query, nextPage)
            }}
            page={page}
            pageSize={results.data.pageSize}
            total={results.data.total}
          />
        ) : null}
        </div>
  </section>
}

export function DiagnosisCatalogDialog({ disabled, excludedIds, localCatalog, locale, mode = 'add', onOpenChange, onSelect, search }: {
  disabled?: boolean
  excludedIds: ReadonlySet<string>
  localCatalog: ClinicalCatalog['diagnoses']
  locale: WorkspaceLocale
  mode?: TriggerMode
  onOpenChange?: (open: boolean) => void
  onSelect: (selection: DiagnosisCatalogSelection) => void
  search: ReferenceCatalogSearches['diagnoses']
}) {
  const messages = copy[locale]
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<DiagnosisCatalogSelection>()
  const changeOpen = (next: boolean) => {
    setOpen(next)
    onOpenChange?.(next)
  }
  const confirm = (selection = selected) => {
    if (selection === undefined || search.isFetching || excludedIds.has(selection.catalogItemId)) return
    onSelect(selection)
    changeOpen(false)
  }
  return <Dialog onOpenChange={changeOpen} open={open}>
    <CatalogTriggerButton catalog="diagnosis" {...(disabled === undefined ? {} : { disabled })} label={mode === 'replace' ? messages.replaceDiagnosis : messages.addDiagnosis} mode={mode} onClick={() => { setSelected(undefined); changeOpen(true) }} />
    <DialogContent data-agent-catalog="diagnosis" className="h-[min(680px,calc(100svh-2rem))] sm:max-w-4xl">
      <DialogHeader><DialogTitle>{messages.chooseDiagnosis}</DialogTitle><DialogDescription>{messages.diagnosisDescription}</DialogDescription></DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-0">{open ? <DiagnosisCatalogPicker active={open} excludedIds={excludedIds} localCatalog={localCatalog} locale={locale} onConfirm={confirm} onSearchReset={() => setSelected(undefined)} onSelect={setSelected} search={search} selectedId={selected?.catalogItemId} /> : null}</div>
      <DialogFooter><DialogClose render={<Button type="button" variant="outline" />}>{messages.close}</DialogClose><Button disabled={selected === undefined || search.isFetching} onClick={() => confirm()} type="button">{messages.confirmDiagnosis}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}

export interface DiagnosisComposerTarget {
  key: string
  catalogItemId: string
  code: string
  display: string
  note: string
  referenceConcept?: DiagnosisDraftEntry['referenceConcept']
  role: DiagnosisDraftEntry['role']
  verificationStatus: DiagnosisVerificationStatus
}

/** 同窗连续加入；页面拥有完整诊断组，未加入的输入也按就诊私有保存。 */
export function DiagnosisComposerDialog({
  atCapacity = false, defaultRole, disabled = false, draftScope, excludedIds, localCatalog, locale, onConfirm, onOpenChange, open, pendingItems, search, target, validationFocus,
}: {
  atCapacity?: boolean
  defaultRole: DiagnosisDraftEntry['role']
  disabled?: boolean
  draftScope: string
  excludedIds: ReadonlySet<string>
  localCatalog: ClinicalCatalog['diagnoses']
  locale: WorkspaceLocale
  onConfirm: (selection: DiagnosisCatalogSelection, role: DiagnosisDraftEntry['role'], note: string, verificationStatus: DiagnosisVerificationStatus) => boolean
  onOpenChange: (open: boolean) => void
  open: boolean
  pendingItems?: ReactNode
  search: ReferenceCatalogSearches['diagnoses']
  target: DiagnosisComposerTarget | undefined
  validationFocus?: { field: 'catalogItemId' | 'role' | 'note' | 'verificationStatus'; revision: number } | undefined
}) {
  const messages = copy[locale]
  const markEdited = useDoctorDraftFieldEdit()
  const composer = useDiagnosisComposerDraft(draftScope, target?.key)
  const selected = composer.value ?? undefined
  const role = selected?.role ?? defaultRole
  const verificationStatus = selected?.verificationStatus ?? 'provisional'
  const note = selected?.note ?? ''
  const setRole = (role: DiagnosisDraftEntry['role']) => composer.save(previous => previous === null ? null : { ...previous, role })
  const setNote = (note: string) => composer.save(previous => previous === null ? null : { ...previous, note })
  // latest-ref：打开瞬间读取当时的编辑目标，避免把易变 target 写进重置副作用的依赖。
  const targetRef = useRef(target)
  targetRef.current = target
  const editorIdentity = target?.key ?? 'add'
  const initialFocus = useComposerValidationFocus('diagnosis', open, editorIdentity, selected !== undefined, validationFocus)
  const openingRef = useRef({ open: false, editorIdentity })
  useEffect(() => {
    if (open && (!openingRef.current.open || openingRef.current.editorIdentity !== editorIdentity)) {
      const current = targetRef.current
      composer.save(previous => current === undefined ? previous?.editingId === undefined ? previous : null
        : previous?.editingId === current.key ? previous : {
            catalogItemId: current.catalogItemId, code: current.code, display: current.display,
            note: current.note, role: current.role, verificationStatus: current.verificationStatus, editingId: current.key,
            ...(current.referenceConcept === undefined ? {} : { referenceConcept: current.referenceConcept }),
          })
    }
    openingRef.current = { open, editorIdentity }
  }, [editorIdentity, open])
  const select = (selection: DiagnosisCatalogSelection | undefined) => {
    if (selection === undefined || disabled || composer.failed || atCapacity && target === undefined) return
    // 换选目录项只更换编码，保留已填的角色与备注（医生填到一半发现选错病，备注仍然适用）。
    composer.save(previous => ({ ...selection, role: previous?.role ?? defaultRole, verificationStatus: previous?.verificationStatus ?? 'provisional', note: previous?.note ?? '',
      ...(target === undefined ? {} : { editingId: target.key }) }))
  }
  const confirm = () => {
    if (selected === undefined || disabled || composer.failed || atCapacity && target === undefined || excludedIds.has(selected.catalogItemId) || role === 'primary' && verificationStatus === 'refuted') return
    if (!onConfirm(selected, role, note.trim(), verificationStatus)) return
    composer.save(() => null)
    if (target !== undefined) onOpenChange(false)
  }
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="flex h-[min(720px,calc(100svh-2.5rem))] flex-col sm:max-w-4xl" data-agent-catalog="diagnosis" initialFocus={initialFocus}>
        <DialogHeader>
          <DialogTitle>{target === undefined ? messages.chooseDiagnosis : messages.editDiagnosis}</DialogTitle>
          <DialogDescription>{messages.diagnosisDescription}</DialogDescription>
        </DialogHeader>
        <OrderComposerLayout locale={locale} catalog={open ? <DiagnosisCatalogPicker active={open} disabled={disabled || composer.failed || atCapacity && target === undefined} excludedIds={excludedIds} localCatalog={localCatalog} locale={locale} onSelect={select} search={search} selectedId={selected?.catalogItemId} /> : null}>
          {pendingItems}
          {composer.failed ? <p role="alert">{locale === 'zh-CN' ? '诊断输入无法读取或保存，请确认清空草稿后再试。' : 'The diagnosis draft could not be read or saved. Confirm discarding it before continuing.'}</p> : null}
          {selected === undefined ? null : (
            <section aria-label={messages.diagnosisDetails} className="flex flex-col gap-4 border-t p-4">
              {/* 当前条目头：编辑的条目可能不在目录结果里（如调整过的建议），必须能看到在编辑谁。 */}
              <div className="min-w-0">
                <h4 className="break-words font-semibold text-sm">{selected.display}</h4>
                <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{selected.code}</p>
              </div>
              <FieldGroup>
                <Field draftKey="diagnosis-composer-role">
                  <FieldTitle>{messages.diagnosisRole}</FieldTitle>
                  <ToggleGroup aria-label={messages.diagnosisRole} className="max-w-full flex-wrap" disabled={disabled} id="diagnosis-composer-role" onValueChange={value => {
                    const next = value[0]
                    if (next === 'primary' || next === 'secondary') {
                      if (next !== role) markEdited('diagnosis-composer-role')
                      setRole(next)
                    }
                  }} size="sm" spacing={1} value={[role]} variant="outline">
                    <ToggleGroupItem value="primary">{messages.primaryDiagnosis}</ToggleGroupItem>
                    {/* 已有主诊断仍保留保护；新增次诊断或尚未保存的次诊断升主允许撤回。 */}
                    <ToggleGroupItem disabled={role === 'primary' && (target?.role ?? defaultRole) !== 'secondary' && verificationStatus !== 'refuted'} value="secondary">{messages.secondaryDiagnosis}</ToggleGroupItem>
                  </ToggleGroup>
                  <FieldDescription>{locale === 'zh-CN'
                    ? '整组诊断保留一条主诊断，其他诊断为次诊断。'
                    : 'Keep one primary diagnosis; all other diagnoses are secondary.'}</FieldDescription>
                </Field>
                <Field data-invalid={role === 'primary' && verificationStatus === 'refuted'}>
                  <FieldLabel htmlFor="diagnosis-composer-verificationStatus">{locale === 'zh-CN' ? '诊断状态' : 'Diagnosis status'}</FieldLabel>
                  <WorkspaceSelect ariaInvalid={role === 'primary' && verificationStatus === 'refuted'} disabled={disabled} id="diagnosis-composer-verificationStatus"
                    items={diagnosisVerificationOptions(locale)} onValueChange={value => {
                      if (value !== null) {
                        markEdited('diagnosis-composer-verificationStatus')
                        composer.save(previous => previous === null ? null : { ...previous, verificationStatus: value })
                      }
                    }} placeholder={messages.choose} value={verificationStatus} />
                  {role === 'primary' && verificationStatus === 'refuted' ? <FieldError>{locale === 'zh-CN' ? '已排除的诊断不能作为主诊断。' : 'A ruled-out diagnosis cannot be primary.'}</FieldError> : null}
                </Field>
                <Field>
                  <FieldLabel htmlFor="diagnosis-composer-note">{messages.diagnosisNote}</FieldLabel>
                  <Textarea aria-label={messages.diagnosisNote} className="min-h-28" disabled={disabled} id="diagnosis-composer-note"
                    maxLength={500} onChange={event => setNote(event.currentTarget.value)} value={note} />
                  <FieldDescription>{note.length} / 500</FieldDescription>
                </Field>
              </FieldGroup>
            </section>
          )}
        </OrderComposerLayout>
        <OrderComposerFooter hint={disabled ? (locale === 'zh-CN' ? '正在处理，请稍候' : 'Processing, please wait') : selected === undefined ? (locale === 'zh-CN' ? '请先从左侧选择项目' : 'Choose an item first') : (locale === 'zh-CN' ? '核对右侧信息后加入' : 'Review the fields before adding')}>
          <DialogClose render={<Button type="button" variant="outline" />}>{locale === 'zh-CN' ? '完成选择' : 'Finish selection'}</DialogClose>
          <Button aria-busy={disabled || undefined} data-busy={disabled || undefined} disabled={selected === undefined || disabled || composer.failed || atCapacity && target === undefined || selected !== undefined && excludedIds.has(selected.catalogItemId) || role === 'primary' && verificationStatus === 'refuted'} onClick={confirm} type="button">{disabled ? <Spinner aria-hidden="true" data-icon="inline-start" /> : null}{disabled ? (locale === 'zh-CN' ? '正在处理' : 'Processing') : target === undefined ? messages.confirmDiagnosis : messages.updateDiagnosis}</Button>
        </OrderComposerFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface MedicationComposerFields {
  courseDays: number | null
  doseText: string
  frequencyCode: string
  instructions?: string | undefined
  quantity: number | null
  routeCode: string
}

function useComposerValidationFocus(kind: 'diagnosis' | 'medication', open: boolean, identity: string, ready: boolean,
  request: { field: string; revision: number } | undefined) {
  const field = request?.field, revision = request?.revision
  const findControl = () => {
    const dialog = document.querySelector(`[data-agent-catalog="${kind}"]`)
    return field === 'catalogItemId' ? dialog?.querySelector<HTMLElement>('input') ?? null
      : field === 'role' ? dialog?.querySelector<HTMLElement>('#diagnosis-composer-role button') ?? null
        : dialog?.querySelector<HTMLElement>(`#${kind}-composer-${field === 'courseDays' ? 'course' : field === 'doseText' ? 'dose' : field === 'frequencyCode' ? 'frequency' : field === 'routeCode' ? 'route' : field}`) ?? null
  }
  useEffect(() => {
    if (!open || !ready || field === undefined) return
    const frame = requestAnimationFrame(() => findControl()?.focus())
    return () => cancelAnimationFrame(frame)
  }, [kind, open, identity, ready, field, revision])
  return field === undefined ? undefined : findControl
}

export function medicationComposerInvalidFields(selection: MedicationCatalogSelection, fields: MedicationComposerFields): Set<keyof MedicationComposerFields> {
  const medication = selection.kind === 'local' ? selection.medication : undefined
  const allowedRouteCodes = medication?.allowedRouteCodes ?? (selection.kind === 'reference' ? selection.product.allowedRouteCodes : [])
  const invalid = new Set<keyof MedicationComposerFields>()
  const dose = fields.doseText.trim(), frequency = fields.frequencyCode.trim()
  const frequencyValid = medication === undefined
    ? prescriptionDraftItemSchema.shape.frequencyCode.safeParse(frequency).success
    : medication.allowedFrequencyCodes.includes(frequency)
  // Daily-dose validation requires a supported frequency; an invalid frequency is its own field error.
  if (!prescriptionDraftItemSchema.shape.doseText.safeParse(dose).success
    || medication !== undefined && frequencyValid && !medicationRegimenDoseAllowed(medication, dose, frequency)) invalid.add('doseText')
  if (!frequencyValid) invalid.add('frequencyCode')
  const route = medicationRouteSchema.safeParse(fields.routeCode.trim())
  if (!route.success || !allowedRouteCodes.includes(route.data)) invalid.add('routeCode')
  const course = prescriptionDraftItemSchema.shape.courseDays.safeParse(fields.courseDays)
  if (!course.success || medication !== undefined && !medication.allowedCourseDays.includes(course.data)) invalid.add('courseDays')
  const quantity = prescriptionDraftItemSchema.shape.quantity.safeParse(fields.quantity)
  if (!quantity.success || medication !== undefined && !medicationQuantityAllowed(medication, quantity.data, fields.courseDays ?? 1, frequency)) invalid.add('quantity')
  if (!prescriptionDraftItemSchema.shape.instructions.safeParse(fields.instructions?.trim() || undefined).success) invalid.add('instructions')
  return invalid
}

export interface MedicationComposerTarget {
  key: string
  fields: MedicationComposerFields
  selection: MedicationCatalogSelection
}

const medicationComposerSelectionId = (selection: MedicationCatalogSelection): string =>
  selection.kind === 'reference' ? selection.product.id : selection.medication.id

function formatLocalMedicationPresentation(item: PrescriptionMedication, locale: WorkspaceLocale) {
  const strength = item.strength ?? item.defaultDoseText
  const packageSummary = item.packageDescription === undefined
    ? undefined
    : medicationPackageSummary(item.packageDescription)
  const priceText = item.priceFen === undefined
    ? undefined
    : item.unit
      ? `${formatFen(item.priceFen, locale)}/${item.unit}`
      : formatFen(item.priceFen, locale)
  return {
    packageSummary,
    priceText,
    specText: formatMedicationSpec(strength, item.packageDescription),
    strength,
  }
}

export function localMedicationInsertTarget(
  item: PrescriptionMedication,
  locale: WorkspaceLocale,
): MedicationPackageInsertTarget {
  const { specText } = formatLocalMedicationPresentation(item, locale)
  return {
    packageInsert: item.packageInsert,
    subtitle: [item.dosageForm, specText].filter(Boolean).join(' · ') || undefined,
    title: locale === 'zh-CN' ? item.nameZh : item.nameEn,
  }
}

export function referenceProductInsertTarget(product: ReferenceMedicationProduct): MedicationPackageInsertTarget {
  return {
    subtitle: [product.dosageForm, formatMedicationSpec(product.strength, product.packageDescription), product.manufacturer]
      .filter(Boolean)
      .join(' · ') || undefined,
    title: product.genericName,
  }
}

/** 目录保持打开以连续加入；待开清单由处方页面拥有，最终仍整单开具。 */
export function MedicationComposerDialog({
  atCapacity = false, disabled = false, draftItems, draftScope, excludedIds, localCatalog, locale, lockedSource, onConfirm, onOpenChange, open, pendingItems, search, target, validationFocus,
}: {
  atCapacity?: boolean
  disabled?: boolean
  draftItems: PrescriptionDraftLine[]
  draftScope: string
  excludedIds: ReadonlySet<string>
  localCatalog: PrescriptionMedication[]
  locale: WorkspaceLocale
  lockedSource?: MedicationCatalogSource | undefined
  onConfirm: (selection: MedicationCatalogSelection, fields: MedicationComposerFields) => boolean
  onOpenChange: (open: boolean) => void
  open: boolean
  pendingItems?: ReactNode | ((openInsert: (target: MedicationPackageInsertTarget) => void) => ReactNode)
  search: ReferenceCatalogSearches['medications']
  target: MedicationComposerTarget | undefined
  validationFocus?: { field: keyof MedicationComposerFields | 'catalogItemId'; revision: number } | undefined
}) {
  const messages = copy[locale]
  const [insertTarget, setInsertTarget] = useState<MedicationPackageInsertTarget | null>(null)
  useEffect(() => {
    if (!open) setInsertTarget(null)
  }, [open])
  const markEdited = useDoctorDraftFieldEdit()
  const composer = usePrescriptionComposerDraft(draftScope, draftItems, target?.key)
  const draft = composer.value
  const localMedication = draft === null ? undefined : localCatalog.find(item => item.id === draft.catalogItemId)
  const selected: MedicationCatalogSelection | undefined = draft?.referenceProduct !== undefined
    ? { kind: 'reference', product: draft.referenceProduct }
    : localMedication === undefined ? undefined : { kind: 'local', medication: localMedication }
  const doseText = draft?.fields.doseText ?? '', frequencyCode = draft?.fields.frequencyCode ?? '', routeCode = draft?.fields.routeCode ?? '', instructions = draft?.fields.instructions ?? ''
  const courseDays = draft?.fields.courseDays ?? null, quantity = draft?.fields.quantity ?? null
  const [quantityManuallyEdited, setQuantityManuallyEdited] = useState(false)
  const selectedMedication = selected?.kind === 'local' ? selected.medication : undefined
  const selectedProduct = selected?.kind === 'reference' ? selected.product : undefined
  const changeField = <Field extends keyof MedicationComposerFields>(field: Field, value: MedicationComposerFields[Field]) => {
    if (!disabled) composer.save(previous => previous === null ? null : { ...previous, fields: { ...previous.fields, [field]: value } })
  }
  const updateRegimenField = (patch: Partial<Pick<MedicationComposerFields, 'doseText' | 'frequencyCode' | 'courseDays'>>) => {
    if (disabled) return
    composer.save(previous => {
      if (previous === null) return null
      const nextFields = { ...previous.fields, ...patch }
      if (
        selectedMedication !== undefined
        && selectedMedication.safety !== undefined
        && selectedMedication.outpatientPackage !== undefined
        && !quantityManuallyEdited
      ) {
        const recommended = recommendOutpatientPackageQuantity({
          courseDays: nextFields.courseDays ?? 0,
          doseText: nextFields.doseText,
          frequencyCode: nextFields.frequencyCode,
          outpatientPackage: selectedMedication.outpatientPackage,
          strength: selectedMedication.strength ?? selectedMedication.defaultDoseText,
        })
        if (
          recommended !== undefined
          && nextFields.courseDays !== null
          && medicationQuantityAllowed(selectedMedication, recommended, nextFields.courseDays, nextFields.frequencyCode)
        ) {
          nextFields.quantity = recommended
        }
      }
      return { ...previous, fields: nextFields }
    })
  }
  const setDoseText = (value: string) => updateRegimenField({ doseText: value })
  const setFrequencyCode = (value: string) => updateRegimenField({ frequencyCode: value })
  const setRouteCode = (value: string) => changeField('routeCode', value)
  const setCourseDays = (value: number | null) => updateRegimenField({ courseDays: value })
  const setQuantity = (value: number | null) => {
    setQuantityManuallyEdited(true)
    changeField('quantity', value)
  }
  const setInstructions = (value: string) => changeField('instructions', value || undefined)
  // latest-ref：打开瞬间读取当时的编辑目标，避免把易变 target 写进重置副作用的依赖。
  const targetRef = useRef(target)
  targetRef.current = target
  const editorIdentity = target?.key ?? 'add'
  const initialFocus = useComposerValidationFocus('medication', open, editorIdentity, selected !== undefined, validationFocus)
  const openingRef = useRef({ open, editorIdentity })
  useEffect(() => {
    if (!composer.failed && open && (!openingRef.current.open || openingRef.current.editorIdentity !== editorIdentity)) {
      setQuantityManuallyEdited(false)
      const current = targetRef.current
      composer.save(previous => current === undefined
        ? previous
        : previous ?? {
            catalogItemId: medicationComposerSelectionId(current.selection), fields: current.fields,
            ...(current.selection.kind === 'reference' ? { referenceProduct: current.selection.product } : {}),
          })
    }
    openingRef.current = { open, editorIdentity }
  }, [editorIdentity, open])
  const allowedRouteCodes = selectedMedication?.allowedRouteCodes ?? selectedProduct?.allowedRouteCodes ?? []
  const selectedUnit = selectedMedication?.unit
    ?? (selectedProduct === undefined ? undefined : inferReferencePackageUnit(selectedProduct.packageDescription))
  const recommendedPackageQuantity = selectedMedication?.outpatientPackage === undefined
    ? undefined
    : recommendOutpatientPackageQuantity({
        courseDays: courseDays ?? 0,
        doseText,
        frequencyCode,
        outpatientPackage: selectedMedication.outpatientPackage,
        strength: selectedMedication.strength ?? selectedMedication.defaultDoseText,
      })
  const selectedPackageSummary = selectedMedication === undefined
    ? undefined
    : selectedMedication.packageDescription === undefined
      ? (selectedMedication.outpatientPackage === undefined
          ? undefined
          : `${selectedMedication.outpatientPackage.packSize}${selectedMedication.baseUnit ?? ''}/${selectedMedication.outpatientPackage.unit}`)
      : medicationPackageSummary(selectedMedication.packageDescription)
  const select = (selection: MedicationCatalogSelection | undefined) => {
    if (selection === undefined || disabled || atCapacity && target === undefined) return
    // 换选药品时剂量/频次/途径/疗程/数量的值域随药品变化，重置为该药品默认值；重复点选同一药品保留已填内容。
    if (selected === undefined || medicationComposerSelectionId(selected) !== medicationComposerSelectionId(selection)) {
      setQuantityManuallyEdited(false)
      composer.save(() => ({ catalogItemId: medicationComposerSelectionId(selection),
        ...(selection.kind === 'reference' ? { referenceProduct: selection.product } : {}),
        fields: { doseText: selection.kind === 'local' ? selection.medication.defaultDoseText : '',
          frequencyCode: selection.kind === 'local' ? selection.medication.defaultFrequencyCode : '',
          routeCode: selection.kind === 'local' ? selection.medication.defaultRouteCode : selection.product.defaultRouteCode,
          courseDays: selection.kind === 'local' ? selection.medication.defaultCourseDays : 3,
          quantity: selection.kind === 'local' ? selection.medication.defaultQuantity : 1 } }))
    }
  }
  // 字段值域复用 prescriptionDraftItemSchema 各字段 schema，避免手抄边界与合同漂移；本院药另按目录 allowed 值域收紧。
  const invalidFields = selected === undefined ? new Set<keyof MedicationComposerFields>()
    : medicationComposerInvalidFields(selected, { courseDays, doseText, frequencyCode, instructions, quantity, routeCode })
  const fieldsValid = selected !== undefined && !composer.failed && invalidFields.size === 0 && !(atCapacity && target === undefined)
  const invalidLabels = [...invalidFields].map(field => ({ doseText: messages.dose, frequencyCode: messages.frequency, routeCode: messages.route, courseDays: messages.course, quantity: messages.quantity, instructions: locale === 'zh-CN' ? '给药说明' : 'Instructions' })[field]).join(locale === 'zh-CN' ? '、' : ', ')
  const confirm = () => {
    if (selected === undefined || disabled || !fieldsValid) return
    if (!onConfirm(selected, { courseDays, doseText: doseText.trim(), frequencyCode: frequencyCode.trim(), ...(instructions.trim() ? { instructions: instructions.trim() } : {}), quantity, routeCode: routeCode.trim() })) return
    composer.save(() => null)
    if (target !== undefined) onOpenChange(false)
  }
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="flex h-[min(720px,calc(100svh-2.5rem))] flex-col sm:max-w-4xl" data-agent-catalog="medication" initialFocus={initialFocus}>
        <DialogHeader>
          <DialogTitle>{target === undefined ? messages.chooseMedication : messages.editMedication}</DialogTitle>
          <DialogDescription>{messages.medicationComposerDescription}</DialogDescription>
        </DialogHeader>
        <OrderComposerLayout locale={locale} catalog={open ? <MedicationCatalogPicker active={open} defaultSource={target?.selection.kind ?? (draft?.referenceProduct === undefined ? 'local' : 'reference')} disabled={disabled || composer.failed || atCapacity && target === undefined} excludedIds={excludedIds} localCatalog={localCatalog} locale={locale} lockedSource={lockedSource} onOpenInsert={setInsertTarget} onSelect={select} search={search} {...(selected === undefined ? {} : { selectedId: medicationComposerSelectionId(selected) })} /> : null}>
          {typeof pendingItems === 'function' ? pendingItems(setInsertTarget) : pendingItems}
          {composer.failed ? <p role="alert">{locale === 'zh-CN' ? '用药输入无法读取或保存，请确认清空草稿后再试。' : 'The medicine draft could not be read or saved. Confirm discarding the draft before continuing.'}</p> : null}
          {selected === undefined ? null : (
            <section aria-label={messages.medicationDetails} className="flex flex-col gap-4 border-t p-4">
              {/* 当前条目头：编辑的条目可能不在目录结果里，必须能看到在编辑谁。 */}
              <div className="flex min-w-0 items-start justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="break-words font-semibold text-sm">{selectedProduct?.genericName
                    ?? (locale === 'zh-CN' ? selectedMedication?.nameZh : selectedMedication?.nameEn)}</h4>
                  <p className="mt-1 break-words text-xs text-muted-foreground">{selectedProduct === undefined
                    ? (selectedMedication === undefined ? '' : (() => {
                        const localPresentation = formatLocalMedicationPresentation(selectedMedication, locale)
                        return [messages.hospitalPharmacyTab, localPresentation.specText, localPresentation.priceText].filter(Boolean).join(' · ')
                      })())
                    : [selectedProduct.manufacturer, selectedProduct.strength, medicationPackageSummary(selectedProduct.packageDescription)].filter(Boolean).join(' · ')}</p>
                </div>
                <MedicationInsertTriggerButton
                  locale={locale}
                  onOpen={() => setInsertTarget(selectedProduct !== undefined
                    ? referenceProductInsertTarget(selectedProduct)
                    : localMedicationInsertTarget(selectedMedication!, locale))}
                />
              </div>
              <fieldset className="contents" disabled={disabled || composer.failed}><FieldGroup className="grid min-w-0 grid-cols-2 gap-3">
                <Field data-invalid={invalidFields.has('doseText')}>
                  <FieldLabel htmlFor="medication-composer-dose">{messages.dose}</FieldLabel>
                  {selectedMedication === undefined || selectedMedication.safety ? <Input aria-invalid={invalidFields.has('doseText')} id="medication-composer-dose" maxLength={120} onChange={event => setDoseText(event.currentTarget.value)} value={doseText} />
                    : <WorkspaceSelect ariaInvalid={invalidFields.has('doseText')} id="medication-composer-dose" items={selectedMedication.allowedDoseTexts.map(value => ({ label: value, value }))}
                      onValueChange={value => { if (value !== null) { if (value !== doseText) markEdited('medication-composer-dose'); setDoseText(value) } }}
                      placeholder={messages.choose} value={doseText || null} />}
                </Field>
                <Field data-invalid={invalidFields.has('frequencyCode')}>
                  <FieldLabel htmlFor="medication-composer-frequency">{messages.frequency}</FieldLabel>
                  {selectedMedication === undefined ? <Input aria-invalid={invalidFields.has('frequencyCode')} id="medication-composer-frequency" maxLength={32} onChange={event => setFrequencyCode(event.currentTarget.value)} value={frequencyCode} />
                    : <WorkspaceSelect ariaInvalid={invalidFields.has('frequencyCode')} id="medication-composer-frequency" items={selectedMedication.allowedFrequencyCodes.map(value => ({ label: formatMedicationFrequency(value, locale), value }))}
                      onValueChange={value => { if (value !== null) { if (value !== frequencyCode) markEdited('medication-composer-frequency'); setFrequencyCode(value) } }}
                      placeholder={messages.choose} value={frequencyCode || null} />}
                </Field>
                <Field data-invalid={invalidFields.has('routeCode')}>
                  <FieldLabel htmlFor="medication-composer-route">{messages.route}</FieldLabel>
                  <WorkspaceSelect ariaInvalid={invalidFields.has('routeCode')} id="medication-composer-route" items={allowedRouteCodes.map(value => ({ label: formatMedicationRoute(value, locale), value }))}
                    onValueChange={value => { if (value !== null) { if (value !== routeCode) markEdited('medication-composer-route'); setRouteCode(value) } }}
                    placeholder={messages.choose} value={routeCode || null} />
                </Field>
                <Field data-invalid={invalidFields.has('courseDays')}>
                  <FieldLabel htmlFor="medication-composer-course">{messages.course}</FieldLabel>
                  {selectedMedication === undefined ? <Input aria-invalid={invalidFields.has('courseDays')} id="medication-composer-course" max={30} min={1} onChange={event => setCourseDays(event.currentTarget.value === '' ? null : Number(event.currentTarget.value))} step={1} type="number" value={courseDays ?? ''} />
                    : <WorkspaceSelect ariaInvalid={invalidFields.has('courseDays')} id="medication-composer-course" items={selectedMedication.allowedCourseDays.map(value => ({ label: `${value} ${messages.days}`, value: String(value) }))}
                      onValueChange={value => { if (value !== null) { if (Number(value) !== courseDays) markEdited('medication-composer-course'); setCourseDays(Number(value)) } }}
                      placeholder={messages.choose} value={courseDays === null ? null : String(courseDays)} />}
                </Field>
                <Field data-invalid={invalidFields.has('quantity')}>
                  <FieldLabel htmlFor="medication-composer-quantity">{messages.quantity}</FieldLabel>
                  {selectedMedication === undefined || selectedMedication.safety ? (
                    <div className="flex items-center gap-2">
                      <Input aria-invalid={invalidFields.has('quantity')} className="min-w-0 flex-1" id="medication-composer-quantity" max={1_000} min={1} onChange={event => setQuantity(event.currentTarget.value === '' ? null : Number(event.currentTarget.value))} step={1} type="number" value={quantity ?? ''} />
                      {selectedUnit ? <span className="shrink-0 text-sm text-muted-foreground">{selectedUnit}</span> : null}
                    </div>
                  ) : (
                    <WorkspaceSelect ariaInvalid={invalidFields.has('quantity')} id="medication-composer-quantity" items={selectedMedication.allowedQuantities.map(value => ({ label: selectedUnit ? `${value} ${selectedUnit}` : String(value), value: String(value) }))}
                      onValueChange={value => { if (value !== null) { if (Number(value) !== quantity) markEdited('medication-composer-quantity'); setQuantity(Number(value)) } }}
                      placeholder={messages.choose} value={quantity === null ? null : String(quantity)} />
                  )}
                  {recommendedPackageQuantity !== undefined && selectedUnit !== undefined ? (
                    <FieldDescription>
                      {locale === 'zh-CN'
                        ? `按当前用法推荐 ${recommendedPackageQuantity} ${selectedUnit}${selectedPackageSummary ? `（${selectedPackageSummary}）` : ''}`
                        : `Recommended: ${recommendedPackageQuantity} ${selectedUnit}${selectedPackageSummary ? ` (${selectedPackageSummary})` : ''}`}
                    </FieldDescription>
                  ) : null}
                </Field>
                <Field className="col-span-2" data-invalid={invalidFields.has('instructions')}>
                  <FieldLabel htmlFor="medication-composer-instructions">{locale === 'zh-CN' ? '给药说明' : 'Instructions'}</FieldLabel>
                  <Input aria-invalid={invalidFields.has('instructions')} id="medication-composer-instructions" maxLength={240} onChange={event => setInstructions(event.currentTarget.value)} value={instructions} />
                </Field>
              </FieldGroup>
              </fieldset>{invalidFields.size === 0 ? null : <FieldError>{messages.medicationFieldsError}</FieldError>}
            </section>
          )}
        </OrderComposerLayout>
        <OrderComposerFooter hint={disabled ? (locale === 'zh-CN' ? '正在处理，请稍候' : 'Processing, please wait') : selected === undefined ? (locale === 'zh-CN' ? '请先从左侧选择项目' : 'Choose an item first')
          : !fieldsValid ? `${locale === 'zh-CN' ? '还差：' : 'Complete: '}${invalidLabels}` : (locale === 'zh-CN' ? '核对右侧信息后加入' : 'Review the fields before adding')}>
          <DialogClose render={<Button type="button" variant="outline" />}>{target === undefined ? (locale === 'zh-CN' ? '完成选择' : 'Finish selecting') : messages.close}</DialogClose>
          <Button aria-busy={disabled || undefined} data-busy={disabled || undefined} data-unavailable={!fieldsValid || disabled ? '' : undefined} disabled={!fieldsValid || disabled} onClick={confirm} type="button">{disabled ? <Spinner aria-hidden="true" data-icon="inline-start" /> : null}{disabled ? (locale === 'zh-CN' ? '正在处理' : 'Processing') : target === undefined ? messages.confirmMedication : messages.updateMedication}</Button>
        </OrderComposerFooter>
        <MedicationPackageInsertSheet locale={locale} onClose={() => setInsertTarget(null)} target={insertTarget} />
      </DialogContent>
    </Dialog>
  )
}

export interface LaboratoryCatalogSelection {
  catalogItemId: string
  code: string
  display: string
  laboratoryService?: LaboratoryServiceSnapshot
  referenceConcept?: ReferenceConceptSnapshot
}

export function LaboratoryCatalogPicker({ active = true, collapsible = false, locale, onConfirm, onSearchReset, onSelect, search, selectedId }: {
  active?: boolean
  collapsible?: boolean
  locale: WorkspaceLocale
  onConfirm?: (selection: LaboratoryCatalogSelection) => void
  onSearchReset?: () => void
  onSelect: (selection: LaboratoryCatalogSelection | undefined) => void
  search: ReferenceCatalogSearches['laboratory']
  selectedId?: string
}) {
  const messages = copy[locale]
  const [expanded, setExpanded] = useState(false)
  const resultsId = useId()
  const resultsVisible = !collapsible || expanded
  const select = (selection: LaboratoryCatalogSelection | undefined) => {
    onSelect(selection)
    if (selection !== undefined) setExpanded(false)
  }
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const initialSearch = useRef(search.onSearch)
  useEffect(() => { initialSearch.current('', 1) }, [])
  const results = search
  const visibleResults = results.data?.items ?? []
  return (
    <div data-agent-catalog="laboratory" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        <CatalogSearchForm
          active={active}
          expansion={collapsible ? { expanded: resultsVisible, onChange: setExpanded, resultsId, locale } : undefined}
          query={query}
          input={input}
          inputLabel={messages.laboratorySearchInput}
          label={messages.searchLaboratory}
          onInputChange={setInput}
          onSearch={() => {
            if (collapsible) setExpanded(true)
            setPage(1)
            onSearchReset?.()
            const nextQuery = input.trim()
            setQuery(nextQuery)
            search.onSearch(nextQuery, 1)
          }}
          pending={results.isFetching}
          placeholder={messages.laboratoryPlaceholder}
        />
        <div hidden={!resultsVisible} id={resultsId} className={cn('min-h-0 flex-1 flex-col gap-3', resultsVisible ? 'flex' : 'hidden')}>
        {results.isPending ? <Skeleton aria-label={locale === 'zh-CN' ? '正在加载检验目录' : 'Loading laboratory catalog'} role="status" className="m-3 min-h-24" /> : results.isError ? (
          <Alert className="mx-4" variant="destructive"><CircleAlertIcon /><AlertTitle>{locale === 'zh-CN' ? '无法加载本院检验目录' : 'Unable to load the hospital laboratory catalog'}</AlertTitle><Button onClick={() => search.onSearch(query, page)} type="button" variant="outline">{locale === 'zh-CN' ? '重试' : 'Retry'}</Button></Alert>
        ) : (
          <div data-catalog-results="" className={onConfirm === undefined ? (collapsible ? 'max-h-[12.5rem] overflow-y-auto border-y' : 'min-h-0 flex-1 overflow-y-auto border-y') : 'mx-4 min-h-0 flex-1 overflow-auto border'}>
            {visibleResults.length === 0 ? (
              <p className="p-8 text-center text-sm text-muted-foreground">
                {messages.noResults}
              </p>
            ) : onConfirm === undefined ? (
              <ul className="flex flex-col gap-0.5 p-1">
                {visibleResults.map(item => {
                  const selection: LaboratoryCatalogSelection = {
                    catalogItemId: item.id,
                    code: item.referenceConcept.code,
                    display: locale === 'zh-CN' ? item.nameZh : (item.nameEn ?? item.nameZh),
                    referenceConcept: item.referenceConcept,
                    laboratoryService: item,
                  }
                  const unpriced = item.outpatientBilling === undefined
                  // 行内检验目录单行紧凑行：项目名截断、LOINC 收尾；未配置门诊价格的项目整行置灰禁选并标注原因。
                  return (
                    <li key={selection.catalogItemId}>
                      <OrderCatalogCandidate label={`${messages.choose} ${selection.display} ${selection.code}`} selected={selectedId === selection.catalogItemId}
                        disabled={unpriced}
                        onSelect={() => { if (!unpriced) select(selectedId === selection.catalogItemId ? undefined : selection) }}>
                        <strong className="min-w-0 truncate text-sm" title={selection.display}>{selection.display}</strong>
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">{selection.code}</span>
                        {item.outpatientBilling === undefined
                          ? <Badge variant="warning" className="ml-auto shrink-0">{locale === 'zh-CN' ? '未配置门诊价格' : 'Price unavailable'}</Badge>
                          : <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground tabular-nums">¥{(item.outpatientBilling.priceFen / 100).toFixed(2)}</span>}
                      </OrderCatalogCandidate>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <Table className="min-w-[620px]" singleScrollContainer>
                <TableHeader className="sticky top-0 z-10 bg-popover">
                  <TableRow>
                    <TableHead className="w-12"><span className="sr-only">{messages.choose}</span></TableHead>
                    <TableHead>{locale === 'zh-CN' ? '检验项目' : 'Laboratory item'}</TableHead>
                    <TableHead className="w-44">LOINC</TableHead>
                    <TableHead className="w-36">{locale === 'zh-CN' ? '报告结构' : 'Report structure'}</TableHead>
                    <TableHead className="w-32">{locale === 'zh-CN' ? '标本' : 'Specimen'}</TableHead>
                    <TableHead className="w-24">TAT</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleResults.map(item => {
                    const selection: LaboratoryCatalogSelection = {
                      catalogItemId: item.id,
                      code: item.referenceConcept.code,
                      display: locale === 'zh-CN' ? item.nameZh : (item.nameEn ?? item.nameZh),
                      referenceConcept: item.referenceConcept,
                      laboratoryService: item,
                    }
                    const unpriced = item.outpatientBilling === undefined
                    const label = `${messages.choose} ${selection.display} ${selection.code}`
                    const resultStructure = item.reportDefinition.results.length > 1
                      ? locale === 'zh-CN'
                        ? `组合 · ${item.reportDefinition.results.length} 项`
                        : `Panel · ${item.reportDefinition.results.length} items`
                      : item.reportDefinition.results[0]?.valueType ?? '-'
                    return (
                      <TableRow
                        className={cn(unpriced && 'opacity-50', selectedId === selection.catalogItemId && 'bg-muted/70')}
                        key={selection.catalogItemId}
                        onDoubleClick={() => { if (!unpriced) (onConfirm ?? select)(selection) }}
                      >
                        <TableCell>
                          <SelectionButton
                            disabled={unpriced}
                            label={label}
                            onSelectedChange={next => select(next ? selection : undefined)}
                            selected={selectedId === selection.catalogItemId}
                          />
                        </TableCell>
                        <TableCell className="font-medium">{selection.display}</TableCell>
                        <TableCell className="font-mono text-xs">{selection.code}</TableCell>
                        <TableCell>{resultStructure}</TableCell>
                        <TableCell>{item.specimen.display}</TableCell>
                        <TableCell className="tabular-nums">{item.tatMinutes} min</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            )}
          </div>
        )}
        {!results.isError && results.data !== undefined ? (
          <CatalogPagination
            locale={locale}
            onPageChange={(nextPage) => {
              setPage(nextPage)
              onSearchReset?.()
              search.onSearch(query, nextPage)
            }}
            page={page}
            pageSize={results.data.pageSize}
            total={results.data.total}
          />
        ) : null}
        </div>
    </div>
  )
}

export function LaboratoryCatalogDialog({ locale, onSelect, search }: {
  locale: WorkspaceLocale
  onSelect: (selection: LaboratoryCatalogSelection) => void
  search: ReferenceCatalogSearches['laboratory']
}) {
  const messages = copy[locale]
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<LaboratoryCatalogSelection>()
  const confirm = (selection = selected) => {
    if (selection === undefined) return
    onSelect(selection)
    setOpen(false)
  }
  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <CatalogTriggerButton catalog="laboratory" label={messages.selectLaboratory} mode="select"
        onClick={() => { setSelected(undefined); setOpen(true) }} />
      <DialogContent className="flex h-[min(720px,calc(100svh-2.5rem))] flex-col overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{messages.chooseLaboratory}</DialogTitle>
          <DialogDescription>{messages.laboratoryDescription}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col p-0"><LaboratoryCatalogPicker active={open} locale={locale} onConfirm={confirm} onSearchReset={() => setSelected(undefined)} onSelect={setSelected}
          search={search} {...(selected === undefined ? {} : { selectedId: selected.catalogItemId })} /></div>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>{messages.close}</DialogClose>
          <Button disabled={selected === undefined} onClick={() => confirm()} type="button">
            {messages.confirmLaboratory}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export type MedicationCatalogSelection =
  | { kind: 'local'; medication: PrescriptionMedication }
  | { kind: 'reference'; product: ReferenceMedicationCatalogItem }

interface MedicationProductGroup {
  product: ReferenceMedicationCatalogItem
  variants: ReferenceMedicationCatalogItem[]
}

export function resolveMedicationDisplayMeta(
  item: {
    packageDescription?: string | undefined
    referenceProduct?: ReferenceMedicationProduct | undefined
    strength?: string | undefined
    unit?: string | undefined
  },
  catalogEntry?: {
    packageDescription?: string | undefined
    strength?: string | undefined
    unit?: string | undefined
  },
) {
  const strength = item.referenceProduct?.strength ?? item.strength ?? catalogEntry?.strength
  const packageDescription = item.referenceProduct?.packageDescription ?? item.packageDescription ?? catalogEntry?.packageDescription
  const unit = item.unit
    ?? (item.referenceProduct === undefined
      ? catalogEntry?.unit
      : inferReferencePackageUnit(item.referenceProduct.packageDescription))
  return { packageDescription, specText: formatMedicationSpec(strength, packageDescription), unit }
}

function medicationProductGroupKey(product: ReferenceMedicationCatalogItem): string {
  return JSON.stringify([
    product.genericName,
    product.strength,
    product.dosageForm,
    product.manufacturer,
    product.approvalNumber,
  ])
}

function groupMedicationProducts(products: ReferenceMedicationCatalogItem[]): MedicationProductGroup[] {
  const groups = new Map<string, MedicationProductGroup>()
  for (const product of products) {
    const key = medicationProductGroupKey(product)
    const group = groups.get(key)
    if (group === undefined) {
      groups.set(key, { product, variants: [product] })
    } else {
      group.variants.push(product)
    }
  }
  return [...groups.values()]
}

function MedicationProductRow({ group, disabled = false, disabledReason, excludedIds, locale, selectionId, onOpenInsert, onSelect, onConfirm }: {
  disabled?: boolean
  disabledReason?: string | undefined
  group: MedicationProductGroup
  excludedIds: ReadonlySet<string>
  locale: WorkspaceLocale
  onOpenInsert?: ((target: MedicationPackageInsertTarget) => void) | undefined
  selectionId?: string | undefined
  onSelect: (selection: MedicationCatalogSelection | undefined) => void
  onConfirm?: (selection: MedicationCatalogSelection) => void
}) {
  const [packageId, setPackageId] = useState<string>()
  const available = (item: ReferenceMedicationCatalogItem) => item.status === 'active' && !excludedIds.has(item.id)
  const item = group.variants.find(variant => variant.id === packageId && available(variant))
    ?? group.variants.find(available)
    ?? group.product
  const unavailable = disabled || !available(item)
  const selection: MedicationCatalogSelection = { kind: 'reference', product: item }
  const selected = group.variants.some(variant => variant.id === selectionId && available(variant))
  const messages = copy[locale]
  const packageSelector = (
        <Select disabled={unavailable} value={item.id} onValueChange={value => {
          const next = group.variants.find(variant => variant.id === value && available(variant))
          if (next === undefined) return
          setPackageId(next.id)
          if (selected) onSelect({ kind: 'reference', product: next })
        }}>
          <SelectTrigger data-agent-medication-package="" className="w-full min-w-0" aria-label={`${locale === 'zh-CN' ? '包装' : 'Package'} ${item.genericName} ${item.manufacturer}`} title={item.packageDescription}>
            <SelectValue className="min-w-0"><span className="truncate" title={item.packageDescription}>{medicationPackageSummary(item.packageDescription)}</span></SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {group.variants.map(variant => (
                <SelectItem disabled={!available(variant)} key={variant.id} value={variant.id}>
                  <span className="max-w-72 truncate" title={variant.packageDescription}>{variant.packageDescription}</span>
                  {excludedIds.has(variant.id) ? (locale === 'zh-CN' ? ' · 已添加' : ' · Added')
                    : variant.status !== 'active' ? (locale === 'zh-CN' ? ' · 停用' : ' · Inactive') : ''}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
  )
  if (onConfirm === undefined) return (
    <li title={[item.manufacturer, item.dosageForm, item.brandName, item.approvalNumber].filter(Boolean).join(' · ') || undefined}>
      <OrderCatalogCandidate
        action={onOpenInsert === undefined ? undefined : <MedicationInsertTriggerButton className="mt-1" locale={locale} onOpen={() => onOpenInsert(referenceProductInsertTarget(item))} />}
        label={`${messages.choose} ${item.genericName} ${item.strength} ${item.packageDescription} ${item.manufacturer} ${item.approvalNumber}`}
        disabled={unavailable}
        selected={selected && selectionId === item.id}
        onSelect={() => onSelect(selection)}
      >
        <strong data-agent-medication-name="" className="min-w-0 truncate text-sm" title={item.genericName}>{item.genericName}</strong>
        <span className="min-w-0 text-xs text-muted-foreground">{item.strength} · {medicationPackageSummary(item.packageDescription)}</span>
        {excludedIds.has(item.id) || item.status !== 'active' ? <span className="text-xs text-muted-foreground">{excludedIds.has(item.id) ? (locale === 'zh-CN' ? '已添加' : 'Added') : (locale === 'zh-CN' ? '停用' : 'Inactive')}</span> : null}
        {disabledReason === undefined ? null : <span className="basis-full text-xs text-muted-foreground">{disabledReason}</span>}
      </OrderCatalogCandidate>
      <div className="min-w-0 px-3 pb-1 pl-9">{packageSelector}</div>
    </li>
  )
  return (
    <TableRow className={cn(unavailable && 'opacity-50', selected && 'bg-muted/70')}
      onDoubleClick={() => { if (!unavailable) onConfirm(selection) }}>
      <TableCell>
        <SelectionButton disabled={unavailable}
          label={`${messages.choose} ${item.genericName} ${item.strength} ${item.packageDescription} ${item.manufacturer} ${item.approvalNumber}`}
          onSelectedChange={next => onSelect(next ? selection : undefined)} selected={selected} />
      </TableCell>
      <TableCell data-agent-medication-name="" className="font-medium">
        <span className="line-clamp-2 whitespace-normal break-words" title={`${item.genericName} · ${item.dosageForm} · ${item.approvalNumber}`}>{item.genericName}</span>
        {disabledReason === undefined ? null : <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{disabledReason}</span>}
      </TableCell>
      <TableCell><span className="line-clamp-2 whitespace-normal break-words" title={item.manufacturer}>{item.manufacturer}</span></TableCell>
      <TableCell><span className="block truncate" title={item.brandName ?? undefined}>{item.brandName ?? '-'}</span></TableCell>
      <TableCell><span className="block truncate" title={item.strength}>{item.strength}</span></TableCell>
      <TableCell onDoubleClick={event => event.stopPropagation()}>
        {packageSelector}
      </TableCell>
    </TableRow>
  )
}

export function MedicationCatalogPicker({
  active = true, collapsible = false, defaultSource, disabled = false, excludedIds, localCatalog, locale, lockedSource, onConfirm, onOpenInsert, onSearchReset, onSelect, search, selectedId: selectionId,
}: {
  active?: boolean
  collapsible?: boolean
  defaultSource?: MedicationCatalogSource | undefined
  disabled?: boolean
  excludedIds: ReadonlySet<string>
  localCatalog: PrescriptionMedication[]
  locale: WorkspaceLocale
  lockedSource?: MedicationCatalogSource | undefined
  onConfirm?: (selection: MedicationCatalogSelection) => void
  onOpenInsert?: ((target: MedicationPackageInsertTarget) => void) | undefined
  onSearchReset?: () => void
  onSelect: (selection: MedicationCatalogSelection | undefined) => void
  search: ReferenceCatalogSearches['medications']
  selectedId?: string | undefined
}) {
  const messages = copy[locale]
  const [expanded, setExpanded] = useState(false)
  const resultsId = useId()
  const resultsVisible = !collapsible || expanded
  const select = (selection: MedicationCatalogSelection | undefined) => {
    onSelect(selection)
    if (selection !== undefined) setExpanded(false)
  }
  const resolvedDefaultSource: MedicationCatalogSource = defaultSource ?? (localCatalog.length > 0 ? 'local' : 'reference')
  const [source, setSource] = useState<MedicationCatalogSource>(resolvedDefaultSource)
  const defaultSourceRef = useRef(resolvedDefaultSource)
  defaultSourceRef.current = resolvedDefaultSource
  const wasActiveRef = useRef(active)
  useEffect(() => {
    if (active && !wasActiveRef.current) {
      setSource(defaultSourceRef.current)
    }
    wasActiveRef.current = active
  }, [active])
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const results = search
  const remoteResults = results.data?.items ?? []
  const isLocalSource = source === 'local'
  const crossSourceReason = isLocalSource
    ? (lockedSource === 'reference' ? messages.lockedToReferenceReason : undefined)
    : (lockedSource === 'local' ? messages.lockedToLocalReason : undefined)
  const localTerms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const localResults = localCatalog.filter(item => {
    const searchable = [item.nameZh, item.nameEn, item.strength, item.packageDescription, item.dosageForm, item.id]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase()
    return localTerms.every(term => searchable.includes(term))
  })
  const referenceGroups = useMemo(
    () => results.data === undefined ? [] : groupMedicationProducts(results.data.items),
    [results.data],
  )
  const searchLatestRef = useRef(search.onSearch)
  const searchParamsRef = useRef({ query, page })
  useEffect(() => {
    searchLatestRef.current = search.onSearch
    searchParamsRef.current = { query, page }
  })
  useEffect(() => {
    if (active && source === 'reference') {
      searchLatestRef.current(searchParamsRef.current.query, searchParamsRef.current.page)
    }
  }, [active, source])
  const switchSource = (nextSource: MedicationCatalogSource) => {
    if (nextSource === source) return
    const nextQuery = input.trim()
    if (nextQuery !== query) {
      setQuery(nextQuery)
      setPage(1)
      searchParamsRef.current = { query: nextQuery, page: 1 }
    }
    setSource(nextSource)
  }
  const sourceTabs = (
    <div className="shrink-0 px-4 pt-2.5">
      <Tabs
        onValueChange={value => {
          if (value === 'local' || value === 'reference') switchSource(value)
        }}
        value={source}
      >
        <TabsList aria-label={messages.medicationSourceLabel} className="w-full">
          <TabsTrigger value="local">{messages.hospitalPharmacyTab}</TabsTrigger>
          <TabsTrigger value="reference">{messages.nationalReferenceTab}</TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  )
const confirm = (selection: MedicationCatalogSelection) => {
    const id = medicationComposerSelectionId(selection)
    const fetchBusy = selection.kind === 'reference' && results.isFetching
    if (!disabled && crossSourceReason === undefined && !fetchBusy && !excludedIds.has(id)) onConfirm?.(selection)
  }
  return <section aria-label={locale === 'zh-CN' ? '药品目录' : 'Medication catalog'} data-agent-catalog="medication" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {collapsible ? null : sourceTabs}
        <CatalogSearchForm
          active={active}
          allowSingleCharacter
          expansion={collapsible ? { expanded: resultsVisible, onChange: setExpanded, resultsId, locale } : undefined}
          query={query}
          input={input}
          inputLabel={messages.medicationSearchInput}
          label={messages.searchMedication}
          onInputChange={setInput}
          onSearch={() => {
            if (collapsible) setExpanded(true)
            setPage(1)
            onSearchReset?.()
            const nextQuery = input.trim()
            setQuery(nextQuery)
            if (source === 'reference') search.onSearch(nextQuery, 1)
          }}
          pending={!isLocalSource && results.isFetching}
          placeholder={messages.medicationPlaceholder}
        />
        <div hidden={!resultsVisible} id={resultsId} className={cn('min-h-0 flex-1 flex-col', resultsVisible ? 'flex' : 'hidden')}>
        {collapsible ? sourceTabs : null}
        {!isLocalSource ? (
          <p className="mx-4 mb-2 rounded-md border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground break-words">
            {messages.externalPrescriptionNotice}
          </p>
        ) : null}
        {!isLocalSource && results.isPending ? <div aria-label={locale === 'zh-CN' ? '正在加载药品目录' : 'Loading medication catalog'} role="status" className="min-h-24 max-h-[12.5rem] px-3 py-2"><Skeleton className="h-24" /></div> : (
          // 行内目录可见高度封顶五条（12.5rem），超出内部滚动；弹窗目录在弹窗可视高度内滚动，撑满左栏。
          <div data-catalog-results="" className={onConfirm === undefined ? (collapsible ? 'max-h-[12.5rem] overflow-y-auto border-y' : 'min-h-0 flex-1 overflow-y-auto border-y') : 'mx-4 min-h-0 max-h-[28rem] flex-1 overflow-auto border'}>
            {!isLocalSource && results.isError ? (
              <Alert className="m-2"><CircleAlertIcon aria-hidden="true" /><AlertTitle>{messages.catalogUnavailable}</AlertTitle>
                <Button disabled={results.isFetching} onClick={() => search.onSearch(query, page)} size="sm" type="button" variant="outline">{locale === 'zh-CN' ? '重试目录' : 'Retry catalog'}</Button>
              </Alert>
            ) : null}
            {isLocalSource && localResults.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2.5 p-6 text-center">
                <p className="text-sm text-muted-foreground">
                  {localCatalog.length === 0
                    ? (lockedSource === 'local' ? messages.localPharmacyNoCombinable : messages.localPharmacyEmpty)
                    : messages.localPharmacyNoMatch}
                </p>
                {lockedSource === 'local' ? null : (
                  <Button onClick={() => switchSource('reference')} size="sm" type="button" variant="outline">
                    {messages.switchToNationalReference}
                  </Button>
                )}
              </div>
            ) : !isLocalSource && remoteResults.length === 0 ? (
              <p className="p-8 text-center text-sm text-muted-foreground">{messages.noResults}</p>
            ) : (
              onConfirm === undefined ? <ul className="flex flex-col gap-0.5 p-1">
                {isLocalSource ? localResults.map(item => {
                  const { priceText, specText } = formatLocalMedicationPresentation(item, locale)
                  return <li key={item.id}>
                    <OrderCatalogCandidate
                      action={onOpenInsert === undefined ? undefined : <MedicationInsertTriggerButton className="mt-1" locale={locale} onOpen={() => onOpenInsert(localMedicationInsertTarget(item, locale))} />}
                      label={`${messages.choose} ${locale === 'zh-CN' ? item.nameZh : item.nameEn}`}
                      selected={selectionId === item.id}
                      disabled={disabled || crossSourceReason !== undefined || excludedIds.has(item.id)}
                      onSelect={() => select({ kind: 'local', medication: item })}
                    >
                      <strong data-agent-medication-name="" className="min-w-0 truncate text-sm">{locale === 'zh-CN' ? item.nameZh : item.nameEn}</strong>
                      {specText ? <span className="min-w-0 text-xs text-muted-foreground">{specText}</span> : null}
                      {priceText ? <span className="shrink-0 tabular-nums text-xs font-medium text-foreground/80">{priceText}</span> : null}
                      {excludedIds.has(item.id) ? <span className="text-xs text-muted-foreground">{locale === 'zh-CN' ? '已添加' : 'Added'}</span> : null}
                      {crossSourceReason === undefined ? null : <span className="basis-full text-xs text-muted-foreground">{crossSourceReason}</span>}
                    </OrderCatalogCandidate>
                  </li>
                }) : referenceGroups.map(group => <MedicationProductRow key={medicationProductGroupKey(group.product)} group={group} disabled={disabled || results.isFetching || crossSourceReason !== undefined} disabledReason={crossSourceReason} excludedIds={excludedIds} locale={locale} onOpenInsert={onOpenInsert} selectionId={selectionId} onSelect={select} />)}
              </ul> : <Table className="min-w-[1000px] table-fixed" singleScrollContainer>
                <TableHeader className="sticky top-0 z-10 bg-popover">
                  <TableRow>
                    <TableHead className="w-12"><span className="sr-only">{messages.choose}</span></TableHead>
                    <TableHead className="w-60">{locale === 'zh-CN' ? '药品名称' : 'Medication name'}</TableHead>
                    <TableHead className="w-48">{locale === 'zh-CN' ? '生产企业' : 'Manufacturer'}</TableHead>
                    <TableHead className="w-32">{locale === 'zh-CN' ? '商品名' : 'Brand name'}</TableHead>
                    <TableHead className="w-44">{locale === 'zh-CN' ? '规格' : 'Strength'}</TableHead>
                    <TableHead className="w-56">{locale === 'zh-CN' ? '包装选择' : 'Package'}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLocalSource ? localResults.map(item => {
                    const selection: MedicationCatalogSelection = { kind: 'local', medication: item }
                    const id = item.id
                    const excluded = excludedIds.has(id)
                    const unavailable = disabled || crossSourceReason !== undefined || excluded
                    const genericName = locale === 'zh-CN' ? item.nameZh : item.nameEn
                    const { packageSummary, priceText, strength } = formatLocalMedicationPresentation(item, locale)
                    const specText = [strength, priceText].filter(Boolean).join(' · ')
                    return (
                      <TableRow
                        className={cn(unavailable && 'opacity-50', selectionId === id && 'bg-muted/70')}
                        key={id}
                        onDoubleClick={() => { if (!unavailable) confirm(selection) }}
                      >
                        <TableCell>
                          <SelectionButton
                            disabled={unavailable}
                            label={`${messages.choose} ${genericName}`}
                            onSelectedChange={next => select(next ? selection : undefined)}
                            selected={selectionId === id}
                          />
                        </TableCell>
                        <TableCell data-agent-medication-name="" className="font-medium">
                          <span className="line-clamp-2 whitespace-normal break-words" title={genericName}>{genericName}</span>
                          {crossSourceReason === undefined ? null : <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{crossSourceReason}</span>}
                        </TableCell>
                        <TableCell>{messages.hospitalPharmacyTab}</TableCell>
                        <TableCell>-</TableCell>
                        <TableCell>{specText || '-'}</TableCell>
                        <TableCell>{excluded ? <Badge variant="secondary">{locale === 'zh-CN' ? '已添加' : 'Added'}</Badge> : (packageSummary ?? '-')}</TableCell>
                      </TableRow>
                    )
                  }) : referenceGroups.map(group => (
                    <MedicationProductRow key={medicationProductGroupKey(group.product)}
                      group={group} disabled={disabled || results.isFetching || crossSourceReason !== undefined} disabledReason={crossSourceReason} excludedIds={excludedIds} locale={locale}
                      selectionId={selectionId} onSelect={select} onConfirm={confirm} />
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}
        {!isLocalSource && results.data !== undefined ? (
          <CatalogPagination
            locale={locale}
            onPageChange={(nextPage) => {
              setPage(nextPage)
              onSearchReset?.()
              search.onSearch(query, nextPage)
            }}
            page={page}
            pageSize={results.data.pageSize}
            total={results.data.total}
          />
        ) : null}
        </div>
  </section>
}

export function MedicationCatalogDialog({ disabled, excludedIds, localCatalog, locale, mode = 'add', onOpenChange, onSelect, search }: {
  disabled?: boolean
  excludedIds: ReadonlySet<string>
  localCatalog: PrescriptionMedication[]
  locale: WorkspaceLocale
  mode?: TriggerMode
  onOpenChange?: (open: boolean) => void
  onSelect: (selection: MedicationCatalogSelection) => void
  search: ReferenceCatalogSearches['medications']
}) {
  const messages = copy[locale]
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<MedicationCatalogSelection>()
  const changeOpen = (next: boolean) => {
    setOpen(next)
    onOpenChange?.(next)
  }
  const selectionId = selected === undefined ? undefined : medicationComposerSelectionId(selected)
  const fetchBusy = selected?.kind === 'reference' && search.isFetching
  const confirm = (selection = selected) => {
    if (selection === undefined || (selection.kind === 'reference' && search.isFetching)) return
    const id = medicationComposerSelectionId(selection)
    if (excludedIds.has(id)) return
    onSelect(selection)
    changeOpen(false)
  }
  return <Dialog onOpenChange={changeOpen} open={open}>
    <CatalogTriggerButton catalog="medication" {...(disabled === undefined ? {} : { disabled })} label={mode === 'replace' ? messages.replaceMedication : messages.addMedication} mode={mode} onClick={() => { setSelected(undefined); changeOpen(true) }} />
    <DialogContent data-agent-catalog="medication" className="h-[min(720px,calc(100svh-2rem))] sm:max-w-6xl">
      <DialogHeader><DialogTitle>{messages.chooseMedication}</DialogTitle><DialogDescription>{messages.medicationDescription}</DialogDescription></DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-0">{open ? <MedicationCatalogPicker active={open} excludedIds={excludedIds} localCatalog={localCatalog} locale={locale} onConfirm={confirm} onSearchReset={() => setSelected(undefined)} onSelect={setSelected} search={search} selectedId={selectionId} /> : null}</div>
      <DialogFooter><DialogClose render={<Button type="button" variant="outline" />}>{messages.close}</DialogClose><Button disabled={selected === undefined || fetchBusy} onClick={() => confirm()} type="button">{messages.confirmMedication}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
