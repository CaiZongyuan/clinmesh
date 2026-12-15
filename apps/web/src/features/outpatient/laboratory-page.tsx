import { OrderComposerLayout, OrderComposerFooter } from '../../shell/order-composer-layout.tsx'
import type { DoctorRecommendationState, DoctorRecommendationSuggestion } from '@clinmesh/contracts/doctor-recommendations'
import type {
  ClinicalCatalog,
  DoctorCaseDetail,
  LaboratoryReport,
  LaboratoryRequest,
} from '@clinmesh/contracts/his'
import { resolveCanonicalItemCode } from '@clinmesh/core/clinical-fact-ledger'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import {
  CheckIcon,
  CircleAlertIcon,
  FlaskConicalIcon,
  RefreshCwIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { indicationLabel, laboratoryGenerationErrorMessage } from '../diagnostics/index.ts'

export { indicationLabel }
import { OrderSetSelectorBar } from '../pharmacy/index.ts'
import { searchReferenceLaboratory } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { formatLaboratoryPrice } from '../../shell/workspace-format.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { resolveOutpatientOrderPrerequisiteGate, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import {
  LaboratoryCatalogPicker,
  type LaboratoryCatalogSelection,
  type ReferenceCatalogSearches,
} from './catalog-picker-dialogs.tsx'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { DoctorDraftEditorScope, DoctorDraftField as Field, useDoctorDraftFieldEdit, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { useDoctorPreparation } from './doctor-preparation-state.tsx'
import { DoctorRecommendationsPanel, type PreparationDraft } from './doctor-recommendations.tsx'
import { PackExternalVerify } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import { InvestigationBilling, InvestigationPrice, missingInvestigationPrice, reviewedInvestigationService } from '../billing-drg/index.ts'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import {
  OutpatientInvestigationActions,
  useAutoAcknowledgeOutpatientReport,
  type OutpatientInvestigationActionContext,
} from '../diagnostics/index.ts'
import { InvestigationServiceDetails } from '../diagnostics/index.ts'
import {
  OUTPATIENT_INVESTIGATION_DRAFT_LIMIT,
  applyOrderSetLabDrafts,
  syncOrderSetExamDraft,
  useInvestigationPreferences,
  useManualInvestigationDrafts,
  useOrderSetExamDraft,
} from './investigation-draft-storage.ts'
import { PendingIndicationLine } from '../cds/index.ts'

export interface LaboratoryPageActions {
  correct: {
    allowed: boolean
    error: Error | null
    lastRequestId?: string
    onSubmit: (request: LaboratoryRequest, input: LaboratoryReportCorrectionInput) => void
    pending: boolean
    pendingRequestId?: string
    successRequestId?: string
  }
  deleteDraft: {
    error: Error | null
    onSubmit: () => void
    pending: boolean
    success?: {
      caseId: string
      draftVersion: number
    }
  }
  issue: {
    error: Error | null
    onSubmit: () => void
    pending: boolean
    successRequestId?: string | undefined
  }
  save: {
    error: Error | null
    /** override 供弹窗确认直写：受控值此刻尚未完成重渲染，渲染闭包读到的还是旧值。 */
    onSubmit: (override?: { catalogItemId: string; indicationCode: string }) => void
    pending: boolean
  }
}

export interface LaboratoryReportCorrectionInput {
  conclusion: string
  reason: string
  results: Array<{ code: string; value: number }>
}

type WorkspaceMessages = ReturnType<typeof getWorkspaceMessages>

function ErrorAlert({ message, title }: { message: string; title: string }): React.JSX.Element {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

/** 目录与适应证一起核对；加入后继续选下一项，正式开立由统一待开清单执行。 */
function LaboratoryComposerDialog({ locale, messages, onConfirm, onOpenChange, open, search, addedItems = [], blocked = false }: {
  addedItems?: readonly string[] | undefined
  blocked?: boolean | undefined
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onConfirm: (selection: LaboratoryCatalogSelection, indicationCode: string) => boolean
  onOpenChange: (open: boolean) => void
  open: boolean
  search: ReferenceCatalogSearches['laboratory']
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const markEdited = useDoctorDraftFieldEdit()
  const openingRef = useRef(open)
  const [selected, setSelected] = useState<LaboratoryCatalogSelection | undefined>()
  const [indicationCode, setIndicationCode] = useState('')
  useEffect(() => {
    if (open && !openingRef.current) {
      setSelected(undefined)
      setIndicationCode('')
    }
    openingRef.current = open
  }, [open])
  const select = (selection: LaboratoryCatalogSelection | undefined) => {
    // 换选项目时适应证跟随项目重置，默认取该项目首个允许值（与控制器解析规则一致）。
    if (selection === undefined || selected === undefined || selection.catalogItemId !== selected.catalogItemId) {
      setIndicationCode(selection?.laboratoryService?.allowedIndicationCodes[0] ?? '')
    }
    setSelected(selection)
  }
  const allowedCodes = selected?.laboratoryService?.allowedIndicationCodes
  const indicationItems = allowedCodes !== undefined
    ? allowedCodes.map(value => ({ value, label: indicationLabel(value, messages) }))
    : indicationCode === '' ? [] : [{ value: indicationCode, label: indicationLabel(indicationCode, messages) }]
  const confirm = () => {
    if (selected === undefined || indicationCode === '') return
    if (!onConfirm(selected, indicationCode)) return
    setSelected(undefined); setIndicationCode('')
  }
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="flex h-[min(720px,calc(100svh-2.5rem))] flex-col sm:max-w-4xl" data-agent-catalog="laboratory">
        <DialogHeader>
          <DialogTitle>{zh ? '选择检验项目' : 'Select laboratory item'}</DialogTitle>
          <DialogDescription>{zh
            ? '连续选择检验项目并分别核对适应证，加入后可继续添加；在待开清单集中开立。'
            : 'Add tests continuously and review each indication. Issue them together from the pending list.'}</DialogDescription>
        </DialogHeader>
        <OrderComposerLayout locale={locale} catalog={<div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {open ? <LaboratoryCatalogPicker active={open} locale={locale} onSelect={select} search={search}
            {...(selected === undefined ? {} : { selectedId: selected.catalogItemId })} /> : null}
        </div>}>
        {selected === undefined ? null : (
          <div className="flex min-w-0 flex-col gap-3 border-t pt-3">
            <InvestigationServiceDetails code={selected.code} locale={locale} name={selected.display} price={selected.laboratoryService?.outpatientBilling}
              facts={selected.laboratoryService === undefined ? [] : [
                { label: zh ? '标本' : 'Specimen', value: selected.laboratoryService.specimen.display },
                { label: zh ? '报告结构' : 'Report structure', value: zh ? `${selected.laboratoryService.reportDefinition.results.length} 项指标` : `${selected.laboratoryService.reportDefinition.results.length} indicators` },
                { label: zh ? '报告时限' : 'Turnaround time', value: zh ? `${selected.laboratoryService.tatMinutes} 分钟` : `${selected.laboratoryService.tatMinutes} min` },
              ]} />
            <Field>
              <FieldLabel htmlFor="laboratory-composer-indication">{messages.laboratoryIndication}</FieldLabel>
              <WorkspaceSelect id="laboratory-composer-indication" items={indicationItems} onValueChange={value => {
                if ((value ?? '') !== indicationCode) markEdited('laboratory-composer-indication')
                setIndicationCode(value ?? '')
              }} value={indicationCode} />
            </Field>
          </div>
        )}
        </OrderComposerLayout>
        <p className="text-sm" role="status">{zh ? `已加入 ${addedItems.length} 项：${addedItems.join('、') || '暂无'}` : `${addedItems.length} added: ${addedItems.join(', ') || 'None'}`}</p>
        <OrderComposerFooter hint={selected === undefined ? (zh ? '请先从左侧选择项目' : 'Choose an item first') : indicationCode === '' ? (zh ? '还差：检验适应证' : 'Complete the laboratory indication') : (zh ? '核对右侧信息后加入' : 'Review the fields before adding')}>
          <DialogClose render={<Button type="button" variant="outline" />}>{zh ? '关闭' : 'Close'}</DialogClose>
          <Button data-unavailable={blocked || selected === undefined || indicationCode === '' ? '' : undefined} disabled={blocked || selected === undefined || indicationCode === ''} onClick={confirm} type="button">
            {zh ? '加入检验' : 'Add laboratory request'}
          </Button>
        </OrderComposerFooter>
      </DialogContent>
    </Dialog>
  )
}

export function LaboratoryPage({
  active = true,
  actionContext,
  actions,
  catalogError,
  catalogPending,
  detail,
  elementId,
  indicationCode,
  issueLegacyOrderError,
  issueLegacyOrderPending,
  laboratoryCatalog,
  laboratoryItemId,
  locale,
  messages,
  onIndicationChange,
  onIssueLegacyOrder,
  onLaboratoryItemChange,
  readOnly,
  referenceSearch,
  recommendationRevision,
  recommendationScope,
  selectedReportId,
  selectedRequestId,
  onSelectRequest,
  orderGate,
  showCorrection,
}: {
  active?: boolean | undefined
  editDraft?: boolean | undefined
  actions: LaboratoryPageActions
  actionContext?: OutpatientInvestigationActionContext | undefined
  catalogError: Error | null
  catalogPending: boolean
  detail: DoctorCaseDetail
  elementId: string
  indicationCode: string
  issueLegacyOrderError: Error | null
  issueLegacyOrderPending: boolean
  laboratoryCatalog: ClinicalCatalog['laboratory']
  laboratoryItemId: string
  locale: WorkspaceLocale
  messages: WorkspaceMessages
  onIndicationChange: (value: string) => void
  onIssueLegacyOrder: () => void
  onLaboratoryItemChange: (value: string) => void
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  readOnly: boolean
  referenceSearch: ReferenceCatalogSearches['laboratory']
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  selectedReportId?: string | undefined
  selectedRequestId?: string | undefined
  onSelectRequest?: ((id: string) => void) | undefined
  showCorrection: boolean
}): React.JSX.Element {
  const effectiveOrderGate = orderGate ?? resolveOutpatientOrderPrerequisiteGate(detail)
  const firstVisitDraft = detail.drafts?.firstVisit
  const laboratoryItems = laboratoryCatalog.map(item => ({
    label: `${locale === 'zh-CN' ? item.nameZh : item.nameEn} · ${item.priceFen === undefined ? (locale === 'zh-CN' ? '未配置价格' : 'Price unavailable') : formatLaboratoryPrice(item.priceFen, locale)}`,
    value: item.id,
  }))
  const indicationItems = laboratoryCatalog
    .find(item => item.id === laboratoryItemId)
    ?.allowedIndicationCodes.map(code => ({
      label: indicationLabel(code, messages),
      value: code,
    })) ?? []
  const legacyLaboratoryOrder = readOnly
    || detail.consultation !== undefined
    || detail.status !== 'first-visit'
    ? null
    : (
        <section aria-labelledby="laboratory-order-heading" className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold" id="laboratory-order-heading">{messages.laboratoryOrder}</h3>
          {catalogPending ? <Skeleton className="h-20 w-full" /> : catalogError !== null ? (
            <ErrorAlert
              message={getWorkspaceErrorMessage(catalogError, messages)}
              title={getWorkspaceErrorTitle(catalogError, messages, messages.consultationUnavailable)}
            />
          ) : (
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="laboratory-item">{messages.laboratoryItem}</FieldLabel>
                <WorkspaceSelect
                  id="laboratory-item"
                  items={laboratoryItems}
                  onValueChange={value => onLaboratoryItemChange(value ?? '')}
                  value={laboratoryItemId}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="laboratory-indication">{messages.laboratoryIndication}</FieldLabel>
                <WorkspaceSelect
                  id="laboratory-indication"
                  items={indicationItems}
                  onValueChange={value => onIndicationChange(value ?? '')}
                  value={indicationCode}
                />
              </Field>
              <div className="flex justify-end">
                <Button
                  disabled={firstVisitDraft === undefined || issueLegacyOrderPending}
                  onClick={onIssueLegacyOrder}
                  type="button"
                >
                  <FlaskConicalIcon data-icon="inline-start" />
                  {messages.issueLaboratoryOrder}
                </Button>
              </div>
              {issueLegacyOrderError === null ? null : (
                <ErrorAlert
                  message={getWorkspaceErrorMessage(issueLegacyOrderError, messages)}
                  title={getWorkspaceErrorTitle(issueLegacyOrderError, messages, messages.operationFailed)}
                />
              )}
            </FieldGroup>
          )}
        </section>
      )
  const awaitingReport = readOnly || detail.status !== 'awaiting-report' ? null : (
    <Alert>
      <RefreshCwIcon aria-hidden="true" />
      <AlertTitle>{messages.awaitingLisReport}</AlertTitle>
      <AlertDescription>{messages.awaitingLisReportDescription}</AlertDescription>
    </Alert>
  )

  return (
    <div className="@container/laboratory">
      <div id={elementId} tabIndex={-1}>
        {detail.consultation === undefined ? (
          <div className="grid min-w-0 gap-5 @2xl/laboratory:grid-cols-[minmax(18rem,0.8fr)_minmax(0,1.2fr)]">
            <div>{legacyLaboratoryOrder}</div>
            <section aria-labelledby="legacy-laboratory-results-heading" className="flex min-w-0 flex-col gap-3">
              <h3 className="text-sm font-semibold" id="legacy-laboratory-results-heading">{messages.laboratoryResults}</h3>
              {detail.report === undefined ? null : (
                <LaboratoryReportView locale={locale} messages={messages} report={detail.report} />
              )}
              {awaitingReport}
              {detail.report === undefined && awaitingReport === null ? (
                <p className="text-sm text-muted-foreground">{messages.noLaboratoryRequests}</p>
              ) : null}
            </section>
          </div>
        ) : catalogPending ? <Skeleton className="h-72 w-full" /> : catalogError !== null ? (
          <ErrorAlert
            message={getWorkspaceErrorMessage(catalogError, messages)}
            title={getWorkspaceErrorTitle(catalogError, messages, messages.consultationUnavailable)}
          />
        ) : (
          <LaboratoryRequestEditor
            actionContext={actionContext}
            active={active}
            actions={actions}
            caseId={detail.caseId}
            encounter={detail.encounter}
            examDraftVersion={detail.examinationRequests?.draftVersion ?? 0}
            catalog={laboratoryCatalog}
            indicationCode={indicationCode}
            key={`laboratory-request:${detail.caseId}`}
            laboratoryItemId={laboratoryItemId}
            locale={locale}
            messages={messages}
            onIndicationChange={onIndicationChange}
            onLaboratoryItemChange={onLaboratoryItemChange}
            readOnly={readOnly}
            referenceSearch={referenceSearch}
            recommendationRevision={recommendationRevision}
            recommendationScope={recommendationScope}
            selectedReportId={selectedReportId}
            selectedRequestId={selectedRequestId}
            onSelectRequest={onSelectRequest}
            orderGate={effectiveOrderGate}
            showCorrection={showCorrection}
            state={detail.laboratoryRequests}
          />
        )}
      </div>
    </div>
  )
}

function LaboratoryRequestEditor({
  active,
  actionContext,
  actions,
  caseId,
  encounter,
  examDraftVersion,
  catalog,
  indicationCode,
  laboratoryItemId,
  locale,
  messages,
  onIndicationChange,
  onLaboratoryItemChange,
  orderGate,
  readOnly,
  referenceSearch,
  recommendationRevision,
  recommendationScope,
  selectedReportId,
  selectedRequestId,
  onSelectRequest,
  showCorrection,
  state,
}: {
  active: boolean
  actionContext?: OutpatientInvestigationActionContext | undefined
  actions: LaboratoryPageActions
  caseId: string
  encounter: DoctorCaseDetail['encounter']
  examDraftVersion: number
  catalog: ClinicalCatalog['laboratory']
  indicationCode: string
  laboratoryItemId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onIndicationChange: (value: string) => void
  onLaboratoryItemChange: (value: string) => void
  orderGate: OutpatientOrderPrerequisiteGate
  readOnly: boolean
  referenceSearch: ReferenceCatalogSearches['laboratory']
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  selectedReportId?: string | undefined
  selectedRequestId?: string | undefined
  onSelectRequest?: ((id: string) => void) | undefined
  showCorrection: boolean
  state: DoctorCaseDetail['laboratoryRequests']
}): React.JSX.Element {
  const preparation = useDoctorPreparation()
  const dismissDraftItem = useDoctorDraftItemEdit()
  const submitting = preparation?.submitting('laboratory') === true
  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const [selectedReference, setSelectedReference] = useState<LaboratoryCatalogSelection | undefined>(
    () => {
      const reference = state?.draft?.referenceConcept
      return reference === undefined
        ? undefined
        : {
            catalogItemId: state?.draft?.catalogItemId ?? reference.id,
            code: reference.code,
            display: reference.display,
            referenceConcept: {
              ...reference,
              domain: 'laboratory',
              status: 'active',
            },
          }
    },
  )
  const draftScope = JSON.stringify([recommendationScope, caseId, encounter.id, 'laboratory'])
  const manualDrafts = useManualInvestigationDrafts(draftScope)
  const pack = usePackPanelSupport({ caseId, enabled: active && !readOnly, kind: 'laboratory', revision: recommendationRevision, scope: recommendationScope })
  const draftPreferences = useInvestigationPreferences(draftScope)
  const unsavedExam = useOrderSetExamDraft(caseId, encounter.id)
  const selectedItem = catalogById.get(laboratoryItemId)
  const selectedConcept = selectedReference?.catalogItemId === laboratoryItemId ? selectedReference : undefined
  const selectedDraft = state?.draft?.catalogItemId === laboratoryItemId ? state.draft : undefined
  const selectedService = selectedConcept?.laboratoryService ?? selectedDraft?.laboratoryService
    ?? referenceSearch.data?.items.find(item => item.id === laboratoryItemId)
  const selectedDisplay = (locale === 'zh-CN' ? selectedItem?.nameZh : selectedItem?.nameEn)
    ?? (locale === 'zh-CN' ? selectedService?.nameZh : selectedService?.nameEn)
    ?? selectedConcept?.display
    ?? selectedDraft?.referenceConcept?.display
  const legacyVersion = state?.draft !== undefined ? `${state.draftVersion}:${state.draft.catalogItemId}`
    : laboratoryItemId === '' || manualDrafts.legacyVersion !== undefined ? undefined : `unsaved:${laboratoryItemId}`
  useEffect(() => {
    if (readOnly || manualDrafts.failed || legacyVersion === undefined || manualDrafts.legacyVersion === legacyVersion) return
    const id = state?.draft?.catalogItemId ?? laboratoryItemId
    if (!draftPreferences.save(previous => ({ ...previous,
      edits: Object.fromEntries(Object.entries(previous.edits).filter(([key]) => key !== JSON.stringify(['laboratory', id]))) }))) return
    manualDrafts.save(previous => [...previous.filter(row => row.value.kind !== 'laboratory' || row.value.catalogItemId !== id),
      { label: selectedDisplay ?? id, value: { source: 'manual', kind: 'laboratory', catalogItemId: id,
        indicationCode: state?.draft?.indicationCode ?? indicationCode,
        ...reviewedInvestigationService(selectedService ?? catalogById.get(id)) === undefined ? {} : { reviewedService: reviewedInvestigationService(selectedService ?? catalogById.get(id))! },
      } }], legacyVersion)
  })
  const [composerOpen, setComposerOpen] = useState(false)
  const laboratorySnapshotsFor = (id: string) => [
    referenceSearch.data?.items.find(service => service.id === id),
    selectedService?.id === id ? selectedService : undefined,
    state?.draft?.laboratoryService?.id === id ? state.draft.laboratoryService : undefined,
  ] as const
  const serviceFor = (id: string, recommendations?: DoctorRecommendationState) => {
    const [reference, selected, draft] = laboratorySnapshotsFor(id)
    return [
      recommendations?.laboratoryServices?.find(service => service.id === id),
      reference, catalogById.get(id), selected, draft,
    ].filter(service => service !== undefined).toSorted((left, right) => right.version - left.version
      || (right.outpatientBilling?.version ?? 0) - (left.outpatientBilling?.version ?? 0))[0]
  }
  const recommendationUnavailableReason = (value: PreparationDraft | DoctorRecommendationSuggestion, recommendations?: DoctorRecommendationState): string | undefined => {
    if (actions.save.pending || actions.issue.pending || actions.deleteDraft.pending) {
      return messages.recommendationRequestTargetUnavailable
    }
    if (value.kind !== 'laboratory') return messages.recommendationRequestTargetUnavailable
    const target = serviceFor(value.catalogItemId, recommendations)
    if (target === undefined) return 'reviewedService' in value && value.reviewedService?.outpatientBilling != null ? undefined : messages.recommendationRequestTargetUnavailable
    if (!target.allowedIndicationCodes.includes(value.indicationCode)) return messages.recommendationRequestTargetUnavailable
    return target.outpatientBilling === undefined ? missingInvestigationPrice(locale) : undefined
  }
  const attemptedLabHydrationRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (readOnly || manualDrafts.failed) return
    const unhydrated = manualDrafts.rows.filter(
      row => row.value.kind === 'laboratory' && row.value.reviewedService?.outpatientBilling == null,
    )
    if (unhydrated.length === 0) return

    // 1. Synchronous hydration from already-loaded catalogs
    const syncMatches = new Map<string, ReturnType<typeof reviewedInvestigationService>>()
    for (const row of unhydrated) {
      if (row.value.kind !== 'laboratory') continue
      const found = serviceFor(row.value.catalogItemId)
      const reviewed = reviewedInvestigationService(found)
      if (reviewed?.outpatientBilling != null) {
        syncMatches.set(row.value.catalogItemId, reviewed)
      }
    }
    if (syncMatches.size > 0) {
      manualDrafts.save(previous => previous.map((row) => {
        if (row.value.kind !== 'laboratory') return row
        const reviewed = syncMatches.get(row.value.catalogItemId)
        return reviewed === undefined ? row : { ...row, value: { ...row.value, reviewedService: reviewed } }
      }))
      return
    }

    // 2. One-shot async lookup against case laboratory catalog for rows added without reviewedService
    const pendingRows = unhydrated.filter(
      row => row.value.kind === 'laboratory' && !attemptedLabHydrationRef.current.has(`${caseId}:${row.value.catalogItemId}`),
    )
    if (pendingRows.length === 0) return
    for (const row of pendingRows) {
      if (row.value.kind === 'laboratory') {
        attemptedLabHydrationRef.current.add(`${caseId}:${row.value.catalogItemId}`)
      }
    }
    const controller = new AbortController()
    void Promise.all(pendingRows.map(async (row) => {
      const value = row.value
      if (value.kind !== 'laboratory') return undefined
      try {
        const res = await searchReferenceLaboratory(caseId, row.label.replace(/[（(][^）)]*[）)]/g, '').trim(), 1, controller.signal)
        const match = res.items.find(item => item.id === value.catalogItemId)
          ?? res.items.find(item => item.nameZh === row.label)
          ?? (res.items.length === 1 ? res.items[0] : undefined)
        const reviewed = reviewedInvestigationService(match)
        return reviewed !== undefined && match !== undefined
          ? { oldId: value.catalogItemId, id: match.id, nameZh: match.nameZh, reviewed }
          : undefined
      } catch {
        return undefined
      }
    })).then((resolved) => {
      if (controller.signal.aborted) return
      const valid = resolved.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      if (valid.length === 0) return
      const byOldId = new Map(valid.map(entry => [entry.oldId, entry]))
      manualDrafts.save(previous => previous.map((row) => {
        if (row.value.kind !== 'laboratory') return row
        const hit = byOldId.get(row.value.catalogItemId)
        if (hit === undefined) return row
        return {
          ...row,
          label: hit.nameZh,
          value: {
            ...row.value,
            catalogItemId: hit.id,
            reviewedService: hit.reviewed,
          },
        }
      }))
    })
    return () => controller.abort()
  }, [caseId, manualDrafts.failed, manualDrafts.rows, readOnly, referenceSearch.data])

  const [localRequestId, setLocalRequestId] = useState<string>()
  const handledIssueId = useRef<string | undefined>(actions.issue.successRequestId)
  const requests = state?.requests ?? []
  const activeRequests = requests.filter(request => request.status !== 'cancelled')
  const manualCatalogIds = manualDrafts.rows.flatMap(row => row.value.kind === 'laboratory' ? [row.value.catalogItemId] : [])
  const manualSnapshots = manualCatalogIds.flatMap(id => laboratorySnapshotsFor(id)
    .filter(service => service !== undefined).toSorted((left, right) => right.version - left.version).slice(0, 1))
  const coveredSnapshots = [
    ...activeRequests.map(request => request.laboratoryService),
    ...manualSnapshots,
  ].filter(service => service !== undefined)
  const coveredServiceIds = new Set([
    ...activeRequests.map(request => request.catalogItemId),
    ...manualCatalogIds,
    ...coveredSnapshots.flatMap(service => [service.id, ...service.componentServiceIds]),
  ])
  const coveredResultCodes = new Set([
    ...activeRequests.flatMap(request => [request.referenceConcept?.code, ...(request.report?.results.map(result => result.code) ?? [])]),
    ...manualCatalogIds.map(id => catalogById.get(id)?.referenceConcept?.code),
    ...coveredSnapshots.flatMap(service => [service.referenceConcept.code, ...service.reportDefinition.results.map(result => result.referenceConcept.code)]),
  ].filter(code => code !== undefined).map(resolveCanonicalItemCode))
  const pendingPack = { ...pack, rows: pack.rows.filter(row => {
    if (!row.tipOnly) return true
    const catalogItemId = row.value?.kind === 'laboratory' ? row.value.catalogItemId : undefined
    return (catalogItemId === undefined || !coveredServiceIds.has(catalogItemId))
      && !row.itemCodes.some(code => coveredResultCodes.has(resolveCanonicalItemCode(code)))
  }) }
  const selectRequest = (id: string) => { setLocalRequestId(id); onSelectRequest?.(id) }
  const activeRequest = requests.find(request => request.id === (selectedRequestId ?? localRequestId)) ?? requests[0]
  const autoAck = useAutoAcknowledgeOutpatientReport({
    active,
    context: actionContext,
    kind: 'laboratory',
    readOnly,
    request: activeRequest,
  })
  const recordRef = useRef<HTMLElement>(null)
  const requestName = (request: LaboratoryRequest) => {
    const item = catalogById.get(request.catalogItemId)
    return (locale === 'zh-CN' ? item?.nameZh : item?.nameEn)
      ?? (locale === 'zh-CN' ? request.laboratoryService?.nameZh : request.laboratoryService?.nameEn)
      ?? request.referenceConcept?.display ?? request.catalogItemId
  }
  useEffect(() => {
    const id = actions.issue.successRequestId
    if (id === undefined || id === handledIssueId.current || !requests.some(request => request.id === id)) return
    handledIssueId.current = id
    setLocalRequestId(id)
    onSelectRequest?.(id)
  }, [actions.issue.successRequestId, requests, onSelectRequest])
  const requestHeadingId = `laboratory-request-heading-${caseId}`
  const addButton = (
    <Button data-agent-catalog-trigger="laboratory" disabled={manualDrafts.failed || submitting} onClick={() => setComposerOpen(true)} size="sm" type="button" variant="outline">
      <FlaskConicalIcon data-icon="inline-start" />{locale === 'zh-CN' ? '添加检验' : 'Add laboratory item'}
    </Button>
  )
  const [notice, setNotice] = useState('')
  const draftLimitMessage = locale === 'zh-CN'
    ? `最多保留 ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} 项，请先开立或移除项目。`
    : `Keep at most ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} tests; issue or remove a test first.`
  const [discardOpen, setDiscardOpen] = useState(false)
  const [discardTarget, setDiscardTarget] = useState<string>()
  useEffect(() => {
    if (discardTarget === undefined) return
    if (actions.deleteDraft.error !== null) { setDiscardTarget(undefined); return }
    if (state?.draft !== undefined || actions.deleteDraft.success?.caseId !== caseId) return
    if (manualDrafts.save(rows => discardTarget === 'all' ? [] : rows.filter(row => row.value.kind !== 'laboratory' || row.value.catalogItemId !== discardTarget))) {
      setDiscardOpen(false)
      setNotice('')
    }
    setDiscardTarget(undefined)
  })
  const discard = (target: string) => {
    if (state?.draft !== undefined && (target === 'all' || state.draft.catalogItemId === target)) {
      setDiscardTarget(target); actions.deleteDraft.onSubmit()
    } else if (manualDrafts.save(rows => target === 'all' ? [] : rows.filter(row => row.value.kind !== 'laboratory' || row.value.catalogItemId !== target))) {
      setDiscardOpen(false)
      setNotice('')
    }
  }
  const editor = <section aria-labelledby={requestHeadingId} className="flex min-w-0 flex-col gap-2">
    <h3 className="sr-only" id={requestHeadingId}>{messages.laboratoryOrder}</h3>
    <OrderSetSelectorBar
      disabled={readOnly || manualDrafts.failed || submitting}
      itemKinds={['laboratory', 'examination']}
      locale={locale}
      onApply={draft => {
        const lab = applyOrderSetLabDrafts(draft, manualDrafts, draftPreferences)
        if (!lab.saved) {
          return { addedCount: 0, error: locale === 'zh-CN' ? '待开清单保存失败，请检查浏览器存储后重试。' : 'Could not save pending tests.', reviewCount: 0 }
        }
        const { exam, removed } = syncOrderSetExamDraft(draft, unsavedExam, examDraftVersion)
        return {
          addedCount: lab.added,
          ...(exam ? { extraNote: locale === 'zh-CN' ? `已同步预填功能检查「${exam.display}」` : `Pre-filled functional examination "${exam.display}"` } : {}),
          removedCount: lab.removed + removed,
          reviewCount: lab.review,
        }
      }}
      target={{ caseId, scope: 'outpatient' }}
    />
    {manualDrafts.rows.length === 0 ? <p className="text-xs text-muted-foreground">{messages.laboratoryItemEmpty}</p> : null}
    <div className="flex flex-wrap items-center gap-2">
      {manualDrafts.rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT ? (
        <p className="text-xs text-muted-foreground">{draftLimitMessage}</p>
      ) : null}
      <AlertDialog pending={actions.deleteDraft.pending} open={discardOpen} onOpenChange={setDiscardOpen}><AlertDialogTrigger render={<Button size="sm" type="button" variant="outline" disabled={submitting || actions.deleteDraft.pending} />}>
        {locale === 'zh-CN' ? '清空待开清单' : 'Discard pending tests'}
      </AlertDialogTrigger><AlertDialogContent><AlertDialogHeader>
        <AlertDialogTitle>{locale === 'zh-CN' ? '丢弃全部手动待开检验？' : 'Discard all manual pending tests?'}</AlertDialogTitle>
        <AlertDialogDescription>{locale === 'zh-CN' ? '将删除这些未提交输入，已经开立的申请不受影响。' : 'Discard the unsubmitted inputs. Issued requests remain.'}</AlertDialogDescription>
      </AlertDialogHeader>{actions.deleteDraft.error === null ? null : <p role="alert">{getWorkspaceErrorMessage(actions.deleteDraft.error, messages)}</p>}
      <AlertDialogFooter><AlertDialogCancel>{messages.cancel}</AlertDialogCancel><AlertDialogAction disabled={actions.deleteDraft.pending} onClick={() => discard('all')}>{locale === 'zh-CN' ? '确认清空' : 'Confirm discard'}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    </div>
    {manualDrafts.failed ? <ErrorAlert message={locale === 'zh-CN' ? '待开清单无法保存或读取，已停止开立；请确认清空后再试。' : 'Pending storage is unavailable. Confirm discarding before continuing.'} title={messages.operationFailed} /> : null}
    {notice === '' ? null : <p role="alert">{notice}</p>}
    {actions.deleteDraft.error === null ? null : <ErrorAlert message={getWorkspaceErrorMessage(actions.deleteDraft.error, messages)} title={messages.operationFailed} />}
    <DoctorDraftEditorScope id={undefined} open={composerOpen}>{commit => <LaboratoryComposerDialog
      locale={locale} messages={messages} open={composerOpen} onOpenChange={setComposerOpen} search={referenceSearch}
      blocked={manualDrafts.failed || submitting}
      addedItems={manualDrafts.rows.map(row => row.label)}
      onConfirm={(selection, indication) => {
        if (manualDrafts.rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT && !manualDrafts.rows.some(row => row.value.kind === 'laboratory' && row.value.catalogItemId === selection.catalogItemId)) {
          setNotice(draftLimitMessage)
          return false
        }
        const reviewedService = reviewedInvestigationService(selection.laboratoryService ?? catalogById.get(selection.catalogItemId))
        const saved = manualDrafts.save(previous => [...previous.filter(row => row.value.kind !== 'laboratory' || row.value.catalogItemId !== selection.catalogItemId),
          { label: selection.display, value: { source: 'manual', kind: 'laboratory', catalogItemId: selection.catalogItemId, indicationCode: indication,
            ...(reviewedService === undefined ? {} : { reviewedService }) } }])
        if (saved) { commit(); dismissDraftItem(selection.catalogItemId); setNotice('') }
        return saved
      }}
    />}</DoctorDraftEditorScope>
  </section>
  const pending = (
    <DoctorRecommendationsPanel
      caseId={caseId}
      kind="laboratory"
      pack={pendingPack}
      inputRevision={recommendationRevision}
      locale={locale}
      scope={recommendationScope}
      enabled={active && !readOnly}
      disabled={manualDrafts.failed || actions.save.pending || actions.issue.pending || actions.deleteDraft.pending}
      orderGate={orderGate}
      encounter={encounter}
      expectedDraftVersion={state?.draftVersion ?? 0}
      resolveExistingDraft={state?.draft !== undefined}
      manualControls={readOnly ? null : addButton}
      manualItems={manualDrafts.rows}
      onManualChange={item => {
        if (item.value.kind !== 'laboratory' || item.value.source !== 'manual') return false
        const id = item.value.catalogItemId
        let limitExceeded = false
        const saved = manualDrafts.save(previous => {
          const existingIds = previous.flatMap(row => row.value.kind === 'laboratory' ? [row.value.catalogItemId] : [])
          if (existingIds.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT && !existingIds.includes(id)) {
            limitExceeded = true
            return previous
          }
          return [...previous.filter(row => row.value.kind !== 'laboratory' || row.value.catalogItemId !== id), item]
        })
        if (limitExceeded) return draftLimitMessage
        return saved
      }}
      onConfirmed={(values, result) => {
        if (result.recordIds[0] !== undefined) selectRequest(result.recordIds[0])
        const saved = manualDrafts.save(previous => previous.filter(row => !values.some(value => value.source === 'manual' && value.kind === 'laboratory'
          && row.value.kind === 'laboratory' && row.value.catalogItemId === value.catalogItemId && row.value.indicationCode === value.indicationCode
          && (row.value.reviewedService === undefined || row.value.reviewedService.version === value.reviewedService?.version
            && row.value.reviewedService.outpatientBilling?.version === value.reviewedService.outpatientBilling?.version))))
        if (!saved) return false
        if (!values.some(value => value.source === 'manual' && value.kind === 'laboratory' && value.catalogItemId === laboratoryItemId && value.indicationCode === indicationCode)) return true
        onLaboratoryItemChange(''); onIndicationChange(''); setSelectedReference(undefined)
        return true
      }}
      onManualRemove={value => {
        if (value.kind === 'laboratory') discard(value.catalogItemId)
      }}
      unavailableReason={recommendationUnavailableReason}
      manualUnavailableReason={recommendationUnavailableReason}
      investigationServiceFor={(value, recommendations) => value.kind === 'laboratory' ? reviewedInvestigationService(
        serviceFor(value.catalogItemId, recommendations),
      ) ?? value.reviewedService : undefined}
      itemDetails={value => value.kind === 'laboratory' ? <><InvestigationPrice locale={locale} presentation="inline" price={value.reviewedService?.outpatientBilling ?? serviceFor(value.catalogItemId)?.outpatientBilling ?? undefined} /><PendingIndicationLine target={{ caseId: caseId, kind: 'outpatient' }} catalogItemId={value.catalogItemId} revision={recommendationRevision} scope={recommendationScope} /></> : null}
    />
  )
  return (
    <>
      {readOnly || activeRequest === undefined || activeRequest.status === 'cancelled' ? null : <DoctorRecordReviewNotice caseId={caseId}
        authoredAt={activeRequest.authoredAt} locale={locale} onReview={() => {
          selectRequest(activeRequest.id)
          requestAnimationFrame(() => { recordRef.current?.scrollIntoView({ block: 'nearest' }); recordRef.current?.focus() })
        }} />}
      <InvestigationRequestWorkspace
        actionRecords={actionContext === undefined ? undefined : <OutpatientInvestigationActions locale={locale} context={actionContext} kind="laboratory" records={requests.map(request => ({ request, title: requestName(request), statusLabel: laboratoryRequestStatusLabel(request, messages) }))} onSelectRequest={selectRequest} selectedRequestId={activeRequest?.id} readOnly={readOnly} />}
        entry={readOnly ? null : editor} pending={readOnly ? null : <div className="flex min-w-0 flex-col gap-3">
          {pending}
          <PackExternalVerify codes={pack.recognitionWorkupCodes} locale={locale} pack={pack} section />
        </div>}
        locale={locale} selectedRequestId={activeRequest?.id} onSelectRequest={selectRequest}
        requests={requests.map(request => ({ id: request.id, title: requestName(request),
          statusLabel: laboratoryRequestStatusLabel(request, messages), unread: request.status === 'reported',
          inProgress: ['issued', 'accepted', 'in-progress'].includes(request.status) }))}>
        {activeRequest === undefined ? null : (
          <section className="flex min-w-0 flex-col gap-3" aria-label={requestName(activeRequest)} ref={recordRef} tabIndex={-1}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{requestName(activeRequest)}</h3>
              <Badge variant="outline">{laboratoryRequestStatusLabel(activeRequest, messages)}</Badge>
            </div>
            <p className="text-xs text-muted-foreground">{messages.laboratoryIndication}: {indicationLabel(activeRequest.indicationCode, messages)}</p>
            <InvestigationBilling billing={activeRequest.billing} locale={locale} />
            {activeRequest.generationError === undefined ? null : (
              <Alert variant="destructive"><CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{laboratoryGenerationErrorMessage(activeRequest.generationError.code, locale, activeRequest.generationError.message)}</AlertTitle></Alert>
            )}
            {activeRequest.status === 'in-progress' ? (
              <Alert><RefreshCwIcon aria-hidden="true" className="animate-spin" /><AlertTitle>{messages.laboratoryResultPending}</AlertTitle></Alert>
            ) : null}
            {autoAck.error === null ? null : (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>{locale === 'zh-CN' ? '报告自动已阅未完成' : 'Automatic report acknowledgement failed'}</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{getWorkspaceErrorMessage(autoAck.error, messages)}</span>
                  <Button disabled={autoAck.pending} onClick={autoAck.retry} size="sm" type="button" variant="outline">
                    {locale === 'zh-CN' ? '重试已阅' : 'Retry acknowledgement'}
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {activeRequest.report === undefined ? null : (
              <LaboratoryRequestReport correctionAction={actions.correct}
                itemName={requestName(activeRequest)} key={`report:${activeRequest.id}:${activeRequest.report.diagnosticReportId}`}
                locale={locale} messages={messages} readOnly={readOnly} request={activeRequest} selectedReportId={selectedReportId} showCorrection={showCorrection} />
            )}
          </section>
        )}
      </InvestigationRequestWorkspace>
    </>
  )
}


function LaboratoryRequestReport({ correctionAction, itemName, locale, messages, readOnly: _readOnly, request, selectedReportId, showCorrection }: {
  correctionAction: LaboratoryPageActions['correct']
  itemName: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  readOnly: boolean
  request: LaboratoryRequest
  selectedReportId?: string | undefined
  showCorrection: boolean
}): React.JSX.Element {
  const report = request.report
  if (report === undefined) throw new Error('The laboratory report is required')
  const headingId = `laboratory-request-report-${request.id}`
  const correctionSupported = report.results.every(isQuantitativeLaboratoryResult)
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h5 className="text-sm font-semibold" id={headingId}>
          {itemName} · {messages.laboratoryReport}
        </h5>
      </div>
      <LaboratoryReportVersion
        current
        locale={locale}
        messages={messages}
        report={report}
      />
      {correctionAction.allowed && showCorrection && correctionSupported ? (
        <LaboratoryReportCorrectionForm
          action={correctionAction}
          itemName={itemName}
          messages={messages}
          report={report}
          request={request}
        />
      ) : null}
      {request.previousReports.length === 0 ? null : (
        <details open={request.previousReports.some(previous => previous.diagnosticReportId === selectedReportId)}>
          <summary className="cursor-pointer text-xs font-semibold text-muted-foreground">
            {messages.laboratoryReportHistory}
          </summary>
          <div className="mt-3 flex flex-col gap-3">
          {request.previousReports.toReversed().map(previousReport => (
            <LaboratoryReportVersion
              current={false}
              key={previousReport.diagnosticReportId}
              locale={locale}
              messages={messages}
              report={previousReport}
            />
          ))}
          </div>
        </details>
      )}
    </section>
  )
}

function LaboratoryReportCorrectionForm({ action, itemName, messages, report, request }: {
  action: LaboratoryPageActions['correct']
  itemName: string
  messages: ReturnType<typeof getWorkspaceMessages>
  report: LaboratoryReport
  request: LaboratoryRequest
}): React.JSX.Element {
  const [preview, setPreview] = useState<LaboratoryReportCorrectionInput>()
  const pendingThisRequest = action.pending && action.pendingRequestId === request.id
  const quantitativeResults = report.results.filter(isQuantitativeLaboratoryResult)
  const submitPreview = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setPreview({
      conclusion: String(form.get('conclusion') ?? ''),
      reason: String(form.get('reason') ?? ''),
      results: quantitativeResults.map(result => ({
        code: result.code,
        value: Number(form.get(`result:${result.code}`)),
      })),
    })
  }
  return (
    <section className="flex flex-col gap-3 border-t pt-4">
      {action.successRequestId === request.id ? (
        <Alert>
          <CheckIcon aria-hidden="true" />
          <AlertTitle>{messages.laboratoryReportCorrectionSaved}</AlertTitle>
        </Alert>
      ) : null}
      <form
        aria-label={`${messages.openLaboratoryReportCorrection} ${itemName}`}
        onSubmit={submitPreview}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`laboratory-report-correction-conclusion-${request.id}`}>
              {messages.laboratoryReportCorrectionConclusion}
            </FieldLabel>
            <Textarea
              defaultValue={report.conclusion}
              id={`laboratory-report-correction-conclusion-${request.id}`}
              maxLength={2_000}
              minLength={2}
              name="conclusion"
              required
            />
          </Field>
          <FieldSet>
            <FieldLegend variant="label">{messages.result}</FieldLegend>
            <FieldGroup className="grid gap-3 @min-[640px]/case-content:grid-cols-2">
              {quantitativeResults.map(result => (
                <Field key={result.code}>
                  <FieldLabel htmlFor={`laboratory-report-correction-${request.id}-${result.code}`}>
                    {result.display} · {messages.result}
                  </FieldLabel>
                  <Input
                    defaultValue={result.value}
                    id={`laboratory-report-correction-${request.id}-${result.code}`}
                    name={`result:${result.code}`}
                    required
                    step="any"
                    type="number"
                  />
                </Field>
              ))}
            </FieldGroup>
          </FieldSet>
          <Field>
            <FieldLabel htmlFor={`laboratory-report-correction-reason-${request.id}`}>
              {messages.laboratoryReportCorrectionReason}
            </FieldLabel>
            <Textarea
              id={`laboratory-report-correction-reason-${request.id}`}
              maxLength={500}
              minLength={2}
              name="reason"
              required
            />
          </Field>
          <div className="flex justify-end">
            <Button disabled={action.pending} type="submit" variant="outline">
              {pendingThisRequest
                ? <RefreshCwIcon aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                : <FlaskConicalIcon data-icon="inline-start" />}
              {messages.previewLaboratoryReportCorrection}
            </Button>
          </div>
        </FieldGroup>
      </form>
      {action.error !== null && action.lastRequestId === request.id ? (
        <ErrorAlert
          message={getWorkspaceErrorMessage(action.error, messages)}
          title={getWorkspaceErrorTitle(action.error, messages, messages.operationFailed)}
        />
      ) : null}
      <AlertDialog
        pending={action.pending}
        onOpenChange={open => {
          if (!open) setPreview(undefined)
        }}
        open={preview !== undefined}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{messages.confirmLaboratoryReportCorrection}</AlertDialogTitle>
            <AlertDialogDescription>
              {messages.laboratoryReportCorrectionConfirmationDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {preview === undefined ? null : (
            <div className="max-h-[50vh] space-y-3 overflow-y-auto text-sm">
              <dl className="space-y-3">
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {messages.laboratoryReportCorrectionConclusion}
                  </dt>
                  <dd className="mt-1 whitespace-pre-wrap break-words">{preview.conclusion}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{messages.result}</dt>
                  <dd className="mt-1">
                    <ul className="space-y-1.5">
                      {preview.results.map((result, index) => (
                        <li className="flex flex-wrap justify-between gap-x-3 gap-y-1" key={result.code}>
                          <span>{quantitativeResults[index]?.display ?? result.code}</span>
                          <span className="font-medium">
                            {result.value} {quantitativeResults[index]?.unit.display ?? ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {messages.laboratoryReportCorrectionReason}
                  </dt>
                  <dd className="mt-1 whitespace-pre-wrap break-words">{preview.reason}</dd>
                </div>
              </dl>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
            <AlertDialogAction
              disabled={action.pending}
              onClick={() => {
                if (preview === undefined) return
                action.onSubmit(request, preview)
                setPreview(undefined)
              }}
            >
              {messages.confirmLaboratoryReportCorrection}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

export function LaboratoryReportVersion({ current, locale, messages, report }: {
  current: boolean
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  report: LaboratoryReport
}): React.JSX.Element {
  const [resultFilter, setResultFilter] = useState('all')
  const abnormalResults = report.results.filter(
    result => result.interpretation !== 'normal' || ('critical' in result && result.critical === true),
  )
  const results = current && resultFilter === 'abnormal' ? abnormalResults : report.results
  const versionLabel = (
    current
      ? messages.laboratoryReportCurrentVersion
      : messages.laboratoryReportReplacedVersion
  ).replace('{version}', report.revisionNumber.toLocaleString(locale))
  return (
    <div className="flex flex-col gap-3 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={current ? 'secondary' : 'outline'}>{versionLabel}</Badge>
        {report.acknowledgement === undefined ? null : (
          <Badge variant="success">{messages.laboratoryReportAcknowledged}</Badge>
        )}
      </div>
      <p className="text-xs text-muted-foreground tabular-nums">
        {locale === 'zh-CN' ? '报告时间：' : 'Issued: '}{formatClinicalDateTime(report.issuedAt, locale)}
        {report.acknowledgement === undefined ? '' : `${locale === 'zh-CN' ? ' · 已阅：' : ' · Acknowledged: '}${formatClinicalDateTime(report.acknowledgement.acknowledgedAt, locale)}`}
      </p>
      {report.revisionReason === undefined ? null : (
        <p className="text-xs text-muted-foreground">
          <span className="font-medium">{messages.laboratoryReportRevisionReason}: </span>
          {report.revisionReason}
        </p>
      )}
      <p className="text-sm">
        <span className="font-medium">{messages.laboratoryReportConclusion}: </span>
        {report.conclusion}
      </p>
      {current ? (
        <ToggleGroup data-view-switch="" aria-label={locale === 'zh-CN' ? '检验指标显示范围' : 'Laboratory indicator filter'}
          value={[resultFilter]} onValueChange={values => { if (values[0] !== undefined) setResultFilter(values[0]) }} size="sm" variant="outline">
          <ToggleGroupItem value="all">{locale === 'zh-CN' ? '全部指标' : 'All indicators'}</ToggleGroupItem>
          <ToggleGroupItem value="abnormal">{locale === 'zh-CN' ? `仅异常 ${abnormalResults.length}` : `Abnormal only ${abnormalResults.length}`}</ToggleGroupItem>
        </ToggleGroup>
      ) : null}
      {results.length === 0 ? <p className="text-sm text-muted-foreground">{locale === 'zh-CN' ? '本报告没有异常指标' : 'This report has no abnormal indicators'}</p> : <Table className="min-w-[560px]">
        <TableHeader>
          <TableRow>
            <TableHead>{messages.laboratoryItem}</TableHead>
            <TableHead>{messages.result}</TableHead>
            <TableHead>{locale === 'zh-CN' ? '单位' : 'Unit'}</TableHead>
            <TableHead>{messages.referenceRange}</TableHead>
            <TableHead>{locale === 'zh-CN' ? '提示' : 'Interpretation'}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {results.map((result) => {
            const unit = 'unit' in result ? result.unit.display : undefined
            const critical = 'critical' in result && result.critical === true
            return (
              <TableRow key={result.observationId}>
                <TableCell className="break-words whitespace-normal font-medium">
                  {laboratoryResultName(result.code, messages, result.display)}
                </TableCell>
                <TableCell className={`whitespace-nowrap tabular-nums ${critical ? 'font-semibold text-destructive' : ''}`}>{laboratoryResultValue(result.value, undefined, locale, messages)}</TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground">{unit ?? '—'}</TableCell>
                <TableCell className="break-words whitespace-normal">{result.referenceRange.text}</TableCell>
                <TableCell>{result.interpretation === 'normal' && !critical ? <span className="text-xs text-muted-foreground">{messages.normal}</span>
                  : <span className="inline-flex flex-wrap items-center gap-1">
                      {result.interpretation !== 'normal' ? <Badge variant="warning">{interpretationLabel(result.interpretation, messages)}</Badge> : null}
                      {critical ? <Badge variant="destructive">{locale === 'zh-CN' ? '危急值' : 'Critical'}</Badge> : null}
                    </span>}</TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>}
    </div>
  )
}


function LaboratoryReportView({ locale, messages, report }: {
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  report: NonNullable<DoctorCaseDetail['report']>
}): React.JSX.Element {
  return (
    <section aria-labelledby="laboratory-report-heading" className="flex flex-col gap-3 border-b pb-5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold" id="laboratory-report-heading">{messages.laboratoryReport}</h3>
        <Badge variant="secondary">{report.status}</Badge>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{messages.laboratoryItem}</TableHead>
            <TableHead>{messages.result}</TableHead>
            <TableHead>{messages.referenceRange}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.results.map(result => (
            <TableRow key={result.code}>
              <TableCell className="font-medium">{laboratoryResultName(result.code, messages)}</TableCell>
              <TableCell>
                <span>{laboratoryResultValue(result.value, result.unit, locale, messages)}</span>
                {result.interpretation === undefined ? null : (
                  <Badge className="ml-2" variant="outline">{interpretationLabel(result.interpretation, messages)}</Badge>
                )}
              </TableCell>
              <TableCell>{result.referenceRange ?? '—'}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  )
}


function laboratoryResultName(
  code: string,
  messages: ReturnType<typeof getWorkspaceMessages>,
  fallback = code,
): string {
  if (code === '80382-5') return messages.resultCode_803825
  if (code === '6690-2') return messages.resultCode_66902
  if (code === '718-7') return messages.resultCode_7187
  if (code === '777-3') return messages.resultCode_7773
  if (code === '1988-5') return messages.resultCode_19885
  return fallback
}

function laboratoryRequestStatusLabel(
  request: LaboratoryRequest,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (request.status === 'issued') return messages.laboratoryRequestStatus_issued
  if (request.status === 'accepted') return messages.laboratoryRequestStatus_accepted
  if (request.status === 'in-progress') return messages.laboratoryRequestStatus_inProgress
  if (request.status === 'reported') return messages.laboratoryRequestStatus_reported
  if (request.status === 'acknowledged') return messages.laboratoryRequestStatus_acknowledged
  if (request.status === 'generation-failed') return messages.laboratoryRequestStatus_generationFailed
  return messages.laboratoryRequestStatus_cancelled
}

function laboratoryResultValue(
  value: boolean | number | string | { code: string; display: string; system: string },
  unit: string | undefined,
  locale: WorkspaceLocale,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (typeof value === 'boolean') return value ? messages.positive : messages.negative
  if (typeof value === 'object') return value.display
  const formatted = typeof value === 'number' ? new Intl.NumberFormat(locale).format(value) : value
  return unit === undefined ? formatted : `${formatted} ${unit}`
}

function isQuantitativeLaboratoryResult(
  result: LaboratoryReport['results'][number],
): result is Extract<LaboratoryReport['results'][number], { value: number }> {
  return typeof result.value === 'number' && 'unit' in result
}

function interpretationLabel(code: string, messages: ReturnType<typeof getWorkspaceMessages>): string {
  if (code === 'H' || code === 'high') return messages.abnormalHigh
  if (code === 'L' || code === 'low') return messages.abnormalLow
  if (code === 'N' || code === 'normal') return messages.normal
  if (code === 'POS') return messages.positive
  return messages.abnormal
}
