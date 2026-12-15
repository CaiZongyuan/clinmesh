import {
  OrderCatalogCandidate,
  OrderComposerFooter,
  OrderComposerLayout,
  OrderComposerSearch,
} from '../../shell/order-composer-layout.tsx'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import {
  imagingIndicationSchema,
  type DoctorCaseDetail,
  type ExaminationRequest,
  type ExaminationServiceSnapshot,
} from '@clinmesh/contracts/his'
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
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { Empty, EmptyHeader, EmptyTitle } from '@clinmesh/ui/components/empty'
import { FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Spinner } from '@clinmesh/ui/components/spinner'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDownIcon, PlusIcon, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  deleteExaminationRequestDraft,
  getCaseExaminationServices,
  issueExaminationRequest,
  newIdempotencyKey,
  saveExaminationRequestDraft,
} from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  InvestigationBilling,
  InvestigationPrice,
  missingInvestigationPrice,
  reviewedInvestigationService,
} from '../billing-drg/index.ts'
import {
  ClinicalQualityBanner,
  extractClinicalQualityError,
  invalidateDiseasePackQueries,
  PackDismissedLine,
  PackDismissForm,
  PackSourceTag,
  PendingIndicationLine,
  useDismissClinicalPrompt,
} from '../cds/index.ts'
import {
  ExaminationReportText,
  goldenCaseUnprepopulatedErrorMessage,
  InvestigationServiceDetails,
  OutpatientInvestigationActions,
  useAutoAcknowledgeOutpatientReport,
  type OutpatientInvestigationActionContext,
} from '../diagnostics/index.ts'
import { OrderSetSelectorBar } from '../pharmacy/index.ts'
import { DoctorDraftEditorScope, DoctorDraftField as Field, DoctorDraftItem, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import {
  OUTPATIENT_INVESTIGATION_DRAFT_LIMIT,
  applyOrderSetLabDrafts,
  useInvestigationPreferences,
  useManualExaminationDrafts,
  useManualInvestigationDrafts,
  useOrderSetExamDraft,
  type ManualExaminationDraftRow,
} from './investigation-draft-storage.ts'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import { PackExternalVerify, PackPendingRow, PackSettledRows } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import { packDismissLabel, type PackSuggestionRow } from './pack-suggestion-model.ts'
import {
  OutpatientOrderGateGuidance,
  resolveOutpatientOrderPrerequisiteGate,
  type OutpatientOrderPrerequisiteGate,
} from './outpatient-order-gate.tsx'

function ExaminationComposerDialog({
  addedItems,
  draftPending,
  locale,
  notice,
  onConfirm,
  onOpenChange,
  open,
  services,
}: {
  addedItems: string[]
  draftPending: boolean
  locale: WorkspaceLocale
  notice: string
  onConfirm: (input: { indication: string; serviceId: string }) => boolean
  onOpenChange: (open: boolean) => void
  open: boolean
  services: { available: boolean; service: ExaminationServiceSnapshot }[] | undefined
}) {
  const zh = locale === 'zh-CN'
  const openingRef = useRef(open)
  const [serviceId, setServiceId] = useState<string | null>(null)
  const [indication, setIndication] = useState('')
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (open && !openingRef.current) {
      setServiceId(null)
      setIndication('')
      setQuery('')
    }
    openingRef.current = open
  }, [open])

  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const visible = (services ?? []).filter(item => terms.every(term => (
    `${item.service.name} ${item.service.code} ${item.service.bodySite} ${item.service.method} ${item.service.modality}`
      .toLocaleLowerCase()
      .includes(term)
  )))
  const selected = (services ?? []).find(item => item.service.id === serviceId)
  const select = (item: { available: boolean; service: ExaminationServiceSnapshot }) => {
    setServiceId(item.service.id)
    setIndication('')
  }
  const confirm = () => {
    if (serviceId === null || !imagingIndicationSchema.safeParse(indication).success) return
    if (onConfirm({ indication: indication.trim(), serviceId })) {
      setServiceId(null)
      setIndication('')
    }
  }

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="flex h-[min(720px,calc(100svh-2.5rem))] flex-col sm:max-w-4xl" data-agent-catalog="examination">
        <DialogHeader>
          <DialogTitle>{zh ? '选择功能检查' : 'Select functional examination'}</DialogTitle>
          <DialogDescription>
            {zh
              ? '连续选择功能检查并分别填写指征，加入后可继续添加；在待开清单集中开立。'
              : 'Add functional examinations with their own indications, then issue them together from the pending list.'}
          </DialogDescription>
        </DialogHeader>
        <OrderComposerLayout
          locale={locale}
          catalog={
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <OrderComposerSearch>
                <Input
                  aria-label={zh ? '搜索功能检查目录' : 'Search examination catalog'}
                  maxLength={128}
                  onChange={event => setQuery(event.target.value)}
                  placeholder={zh ? '名称、编号、部位或方式' : 'Name, code, body site, or method'}
                  value={query}
                />
              </OrderComposerSearch>
              <div className="min-h-0 flex-1 overflow-y-auto border-y p-1">
                {visible.length === 0 ? (
                  <Empty role="status">
                    <EmptyHeader>
                      <EmptyTitle>{zh ? '没有匹配的功能检查' : 'No matching functional examinations'}</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  <ul className="flex flex-col gap-0.5">
                    {visible.map(({ available, service }) => (
                      <li key={service.id}>
                        <OrderCatalogCandidate
                          disabled={!available || draftPending}
                          onSelect={() => select({ available, service })}
                          selected={serviceId === service.id}
                        >
                          <span className="min-w-0">
                            <strong className="block truncate" title={service.name}>{service.name}</strong>
                            {available ? null : (
                              <span className="block text-xs text-muted-foreground">
                                {zh ? '本院当前未开展' : 'Not currently available'}
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {service.bodySite} · {service.method}
                          </span>
                          {service.outpatientBilling === undefined ? null : (
                            <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                              ¥{(service.outpatientBilling.priceFen / 100).toFixed(2)}
                            </span>
                          )}
                        </OrderCatalogCandidate>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          }
        >
          {selected === undefined ? null : (
            <div className="flex min-w-0 flex-col gap-3 border-t pt-3">
              <InvestigationServiceDetails
                code={selected.service.code}
                facts={[
                  { label: zh ? '部位与方式' : 'Body site and method', value: `${selected.service.bodySite} · ${selected.service.method}` },
                  { label: zh ? '适用条件' : 'Applicability', value: selected.service.applicability },
                ]}
                locale={locale}
                name={selected.service.name}
                price={selected.service.outpatientBilling}
              />
              <Field>
                <FieldLabel htmlFor="examination-composer-indication">{zh ? '检查指征' : 'Indication'}</FieldLabel>
                <Textarea
                  disabled={draftPending}
                  id="examination-composer-indication"
                  maxLength={500}
                  onChange={event => setIndication(event.target.value)}
                  value={indication}
                />
              </Field>
            </div>
          )}
        </OrderComposerLayout>
        <p className="text-sm" role="status">
          {zh
            ? `已加入 ${addedItems.length} 项：${addedItems.join('、') || '暂无'}`
            : `Added ${addedItems.length}: ${addedItems.join(', ') || 'None'}`}
        </p>
        {notice === '' ? null : <p className="text-sm text-destructive" role="alert">{notice}</p>}
        <OrderComposerFooter
          hint={
            draftPending
              ? (zh ? '正在保存，请稍候' : 'Saving, please wait')
              : selected === undefined
                ? (zh ? '请先从左侧选择项目' : 'Choose an item first')
                : !imagingIndicationSchema.safeParse(indication).success
                  ? (indication.trim() ? (zh ? '请核对检查指征' : 'Check the indication') : (zh ? '还差：检查指征' : 'Complete the indication'))
                  : (zh ? '核对右侧信息后加入' : 'Review the fields before adding')
          }
        >
          <DialogClose render={<Button type="button" variant="outline" />}>{zh ? '关闭' : 'Close'}</DialogClose>
          <Button
            data-busy={draftPending || undefined}
            data-unavailable={serviceId === null || !imagingIndicationSchema.safeParse(indication).success || draftPending ? '' : undefined}
            disabled={serviceId === null || !imagingIndicationSchema.safeParse(indication).success || draftPending}
            onClick={confirm}
            type="button"
          >
            {draftPending ? <Spinner aria-hidden="true" data-icon="inline-start" /> : null}
            {draftPending ? (zh ? '正在保存' : 'Saving') : (zh ? '加入功能检查' : 'Add examination')}
          </Button>
        </OrderComposerFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ExaminationPage({
  detail,
  locale,
  readOnly,
  active,
  elementId,
  actionContext,
  orderGate,
  recommendationRevision,
  recommendationScope,
  selectedRequestId,
  onSelectRequest,
}: {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  readOnly: boolean
  active: boolean
  elementId: string
  actionContext: OutpatientInvestigationActionContext | undefined
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  selectedRequestId?: string | undefined
  onSelectRequest: (id: string) => void
}) {
  const effectiveOrderGate = orderGate ?? resolveOutpatientOrderPrerequisiteGate(detail)
  const zh = locale === 'zh-CN'
  const state = detail.examinationRequests
  const draftVersion = state?.draftVersion ?? 0
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const dismissDraftItem = useDoctorDraftItemEdit()
  const recordRef = useRef<HTMLDivElement>(null)

  const examDraftScope = JSON.stringify([recommendationScope, detail.caseId, detail.encounter.id, 'examination'])
  const manualDrafts = useManualExaminationDrafts(examDraftScope)
  const pack = usePackPanelSupport({
    caseId: detail.caseId,
    enabled: active && !readOnly,
    kind: 'examination',
    revision: recommendationRevision,
    scope: recommendationScope,
  })
  const packDismiss = useDismissClinicalPrompt({ caseId: detail.caseId, kind: 'outpatient' }, recommendationScope)
  const unsavedExam = useOrderSetExamDraft(detail.caseId, detail.encounter.id)
  const labDraftScope = JSON.stringify([recommendationScope, detail.caseId, detail.encounter.id, 'laboratory'])
  const labDrafts = useManualInvestigationDrafts(labDraftScope)
  const labPreferences = useInvestigationPreferences(labDraftScope)

  const [composerOpen, setComposerOpen] = useState(false)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const [dismissingKey, setDismissingKey] = useState<string | undefined>(undefined)
  const [unselectedIds, setUnselectedIds] = useState<readonly string[]>([])
  const [editingRow, setEditingRow] = useState<{ serviceId: string; label: string; indication: string } | null>(null)
  const [editError, setEditError] = useState(false)
  const [deleteReview, setDeleteReview] = useState<{
    serviceId: string
    version: number
    encounterVersion: string
    name: string
    indication: string
  } | null>(null)
  const [issueSummary, setIssueSummary] = useState<{ succeeded: number; failed: number } | null>(null)

  const catalog = useQuery({
    queryKey: ['examination-services', detail.caseId],
    enabled: !readOnly,
    queryFn: ({ signal }) => getCaseExaminationServices(detail.caseId, signal),
  })

  // Reset transient selection/status when switching cases
  useEffect(() => {
    setUnselectedIds([])
    setIssueSummary(null)
    setNotice('')
    setDismissingKey(undefined)
    setEditingRow(null)
    setDeleteReview(null)
  }, [detail.caseId])

  // 1. Hydrate server-saved examination draft into the unified multi-item pending list (matching ImagingPage)
  const legacyVersion = state?.draft === undefined ? undefined : `${draftVersion}:${state.draft.service.id}`
  useEffect(() => {
    if (readOnly || manualDrafts.failed || legacyVersion === undefined || manualDrafts.legacyVersion === legacyVersion || state?.draft === undefined) {
      return
    }
    const draft = state.draft
    const reviewed = reviewedInvestigationService(draft.service)
    manualDrafts.save(
      previous => [
        ...previous.filter(row => row.value.serviceId !== draft.service.id),
        {
          label: draft.service.name,
          value: {
            serviceId: draft.service.id,
            indication: draft.indication,
            ...(reviewed !== undefined ? { reviewedService: reviewed } : {}),
          },
        },
      ],
      legacyVersion,
    )
  }, [legacyVersion, manualDrafts.failed, manualDrafts.legacyVersion, readOnly, state?.draft])

  // 2. Migrate any OrderSet exam draft (e.g. applied from Laboratory tab) into the unified pending list
  useEffect(() => {
    if (readOnly || manualDrafts.failed || unsavedExam.value === null) return
    const incoming = unsavedExam.value
    const matched = catalog.data?.items.find(item => item.service.id === incoming.serviceId)?.service
    const reviewed = reviewedInvestigationService(matched)
    const saved = manualDrafts.save((previous) => {
      const others = previous.filter(row => row.value.serviceId !== incoming.serviceId)
      if (others.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) return previous
      return [
        ...others,
        {
          label: matched?.name ?? incoming.serviceId,
          value: {
            serviceId: incoming.serviceId,
            indication: incoming.indication,
            ...(reviewed !== undefined ? { reviewedService: reviewed } : {}),
          },
        },
      ]
    })
    if (saved) {
      unsavedExam.save(() => null)
    }
  }, [catalog.data, manualDrafts.failed, readOnly, unsavedExam.value])

  // 3. Hydrate missing reviewedService / official service name once catalog loads
  useEffect(() => {
    if (readOnly || manualDrafts.failed || catalog.data === undefined) return
    const needsHydration = manualDrafts.rows.some((row) => {
      const matched = catalog.data.items.find(item => item.service.id === row.value.serviceId)?.service
      if (matched === undefined) return false
      return (
        (row.value.reviewedService?.outpatientBilling == null && matched.outpatientBilling !== undefined)
        || row.label === row.value.serviceId
      )
    })
    if (!needsHydration) return
    manualDrafts.save(previous => previous.map((row) => {
      const matched = catalog.data.items.find(item => item.service.id === row.value.serviceId)?.service
      if (matched === undefined) return row
      const reviewed = reviewedInvestigationService(matched)
      return {
        label: row.label === row.value.serviceId ? matched.name : row.label,
        value: {
          ...row.value,
          ...(reviewed !== undefined ? { reviewedService: reviewed } : {}),
        },
      }
    }))
  }, [catalog.data, manualDrafts.failed, manualDrafts.rows, readOnly])

  const serviceById = useMemo(
    () => new Map((catalog.data?.items ?? []).map(item => [item.service.id, item])),
    [catalog.data?.items],
  )

  const removeLocal = (target: string) => {
    const saved = manualDrafts.save(rows => (
      target === 'all' ? [] : rows.filter(row => row.value.serviceId !== target)
    ))
    if (saved) {
      setUnselectedIds(prev => (target === 'all' ? [] : prev.filter(id => id !== target)))
      setNotice('')
    }
    return saved
  }

  const deleteDraftMutation = useMutation({
    mutationFn: async (target: string): Promise<void> => {
      await deleteExaminationRequestDraft(
        {
          encounterId: detail.encounter.id,
          encounterVersion: detail.encounter.versionId,
          expectedDraftVersion: draftVersion,
        },
        newIdempotencyKey(),
      )
      if (removeLocal(target)) {
        setDiscardOpen(false)
        setDeleteReview(null)
      }
    },
    onSettled: () => actionContext?.onChanged(),
  })

  const savedDraftVersionRef = useRef<{ serviceId: string; indication: string; draftVersion: number } | null>(null)
  useEffect(() => {
    savedDraftVersionRef.current = null
  }, [detail.caseId, state?.draftVersion])

  const issueSelectedMutation = useMutation({
    mutationFn: async ({
      rowsToIssue,
      clinicalOverride,
    }: {
      rowsToIssue: readonly ManualExaminationDraftRow[]
      clinicalOverride?: ClinicalOverrideInput | undefined
    }) => {
      let currentDraftVersion = state?.draftVersion ?? 0
      const succeededIds: string[] = []
      let lastIssuedId: string | undefined

      for (const [index, row] of rowsToIssue.entries()) {
        const trimmedIndication = row.value.indication.trim()
        const localSaved = savedDraftVersionRef.current
        const matchesLocalSaved =
          index === 0
          && localSaved !== null
          && localSaved.serviceId === row.value.serviceId
          && localSaved.indication === trimmedIndication
          && localSaved.draftVersion >= currentDraftVersion
        const matchesExistingServerDraft =
          index === 0
          && state?.draft !== undefined
          && state.draft.service.id === row.value.serviceId
          && state.draft.indication.trim() === trimmedIndication
          && currentDraftVersion === (state.draftVersion ?? 0)

        if (matchesLocalSaved) {
          currentDraftVersion = localSaved.draftVersion
        } else if (!matchesExistingServerDraft) {
          const saved = await saveExaminationRequestDraft(
            {
              encounterId: detail.encounter.id,
              encounterVersion: detail.encounter.versionId,
              expectedDraftVersion: currentDraftVersion,
              serviceId: row.value.serviceId,
              indication: trimmedIndication,
            },
            newIdempotencyKey(),
          )
          currentDraftVersion = saved.data.draftVersion
          savedDraftVersionRef.current = {
            serviceId: row.value.serviceId,
            indication: trimmedIndication,
            draftVersion: currentDraftVersion,
          }
        }

        const issued = await issueExaminationRequest(
          {
            encounterId: detail.encounter.id,
            encounterVersion: detail.encounter.versionId,
            expectedDraftVersion: currentDraftVersion,
            ...(clinicalOverride !== undefined ? { clinicalOverride } : {}),
          },
          newIdempotencyKey(),
        )
        currentDraftVersion = issued.data.draftVersion
        savedDraftVersionRef.current = null
        succeededIds.push(row.value.serviceId)
        lastIssuedId = issued.data.request.id
      }

      return { succeededIds, lastIssuedId }
    },
    onSuccess: ({ succeededIds, lastIssuedId }) => {
      const doneSet = new Set(succeededIds)
      manualDrafts.save(previous => previous.filter(row => !doneSet.has(row.value.serviceId)))
      setUnselectedIds(previous => previous.filter(id => !doneSet.has(id)))
      unsavedExam.save(() => null)
      setIssueSummary({ succeeded: succeededIds.length, failed: 0 })
      if (lastIssuedId !== undefined) onSelectRequest(lastIssuedId)
    },
    onSettled: () => {
      void invalidateDiseasePackQueries(queryClient, recommendationScope, { caseId: detail.caseId, kind: 'outpatient' })
      return actionContext?.onChanged()
    },
  })

  const operationPending = deleteDraftMutation.isPending || issueSelectedMutation.isPending

  const rowUnavailableReason = (row: ManualExaminationDraftRow): string | undefined => {
    if (operationPending || catalog.isFetching) return messages.recommendationRequestTargetUnavailable
    const entry = serviceById.get(row.value.serviceId)
    if (entry === undefined) {
      if (row.value.reviewedService?.outpatientBilling != null && imagingIndicationSchema.safeParse(row.value.indication).success) {
        return undefined
      }
      return messages.recommendationRequestTargetUnavailable
    }
    if (!entry.available || !imagingIndicationSchema.safeParse(row.value.indication).success) {
      return messages.recommendationRequestTargetUnavailable
    }
    return entry.service.outpatientBilling === undefined ? missingInvestigationPrice(locale) : undefined
  }

  const rows = manualDrafts.rows
  const packSettledRows = pack.rows.filter(row => row.state === 'ordered' || row.state === 'resulted')
  const packDismissedRows = pack.rows.filter(row => row.state === 'dismissed')
  const packPendingRows = pack.rows.filter(row => row.state === 'pending')
  const packAdvisoryRows = packPendingRows.filter(row => row.tipOnly)
  const packChecklistRows = packPendingRows.filter(row => !row.tipOnly)
  const packOrderableRows = packChecklistRows.filter(row => row.examinationOrder !== undefined)
  const packReadOnlyRows = packChecklistRows.filter(row => row.examinationOrder === undefined)
  const packByServiceId = new Map(packOrderableRows.map(row => [row.examinationOrder!.serviceId, row]))
  const manualServiceIds = new Set(rows.map(row => row.value.serviceId))
  const displayRows: Array<ManualExaminationDraftRow & { pack?: PackSuggestionRow | undefined; isPackOnly?: boolean }> = [
    ...rows.map(row => ({ ...row, pack: packByServiceId.get(row.value.serviceId), isPackOnly: false })),
    ...packOrderableRows
      .filter(row => !manualServiceIds.has(row.examinationOrder!.serviceId))
      .map(row => ({
        label: row.label,
        value: {
          serviceId: row.examinationOrder!.serviceId,
          indication: row.examinationOrder!.indication,
          ...(row.examinationOrder!.reviewedService !== undefined
            ? { reviewedService: row.examinationOrder!.reviewedService }
            : {}),
        },
        pack: row,
        isPackOnly: true,
      })),
  ]
  const eligibleRows = displayRows.filter(row => rowUnavailableReason(row) === undefined)
  const selectedRows = eligibleRows.filter(row => !unselectedIds.includes(row.value.serviceId))
  const unselectedSet = new Set(unselectedIds)

  const dismissPackRow = (key: string, row: PackSuggestionRow) => {
    if (row.dismiss === undefined) return
    packDismiss.reset()
    setDismissingKey(key)
    if (row.tipOnly) {
      packDismiss.mutate({
        cardId: row.dismiss.cardId,
        note: zh ? '医生点击忽略专病提示' : 'Clinician dismissed the disease pack prompt.',
        ...(row.dismiss.packId === null ? {} : { packId: row.dismiss.packId }),
        reasonCode: 'recognition-ignored',
        timing: 'encounter-open',
      }, { onSuccess: () => setDismissingKey(undefined) })
    }
  }
  const dismissFeedback = (key: string, row: PackSuggestionRow | undefined) => {
    if (dismissingKey !== key || row?.dismiss === undefined) return null
    if (row.tipOnly) {
      return packDismiss.isError
        ? <p className="basis-full text-xs text-destructive" role="alert">{getWorkspaceErrorMessage(packDismiss.error, messages)}</p>
        : null
    }
    return (
      <div className="basis-full">
        <PackDismissForm
          dismiss={packDismiss}
          locale={locale}
          onCancel={() => setDismissingKey(undefined)}
          onDone={() => setDismissingKey(undefined)}
          target={row.dismiss}
          timing="encounter-open"
        />
      </div>
    )
  }

  const discardAll = () => {
    if (state?.draft !== undefined) {
      deleteDraftMutation.mutate('all')
    } else if (removeLocal('all')) {
      setDiscardOpen(false)
    }
  }

  const removeSingleRow = (row: ManualExaminationDraftRow) => {
    if (state?.draft !== undefined && state.draft.service.id === row.value.serviceId) {
      setDeleteReview({
        serviceId: row.value.serviceId,
        version: draftVersion,
        encounterVersion: detail.encounter.versionId,
        name: state.draft.service.name,
        indication: state.draft.indication,
      })
      return
    }
    removeLocal(row.value.serviceId)
  }

  const requests = state?.requests ?? []
  const selected = requests.find(item => item.id === selectedRequestId) ?? requests[0]
  const autoAck = useAutoAcknowledgeOutpatientReport({
    active,
    context: actionContext,
    kind: 'examination',
    readOnly,
    request: selected,
  })
  const statusLabel = (request: ExaminationRequest) =>
    ({
      issued: zh ? '待收费/执行' : 'Issued',
      accepted: zh ? '已受理' : 'Accepted',
      'in-progress': zh ? '检查中' : 'In progress',
      reported: zh ? '待阅' : 'Unread',
      acknowledged: zh ? '已阅' : 'Acknowledged',
      cancelled: zh ? '已取消' : 'Cancelled',
      'generation-failed': zh ? '未取得结果' : 'No result',
    })[request.status]

  const addButton = (
    <Button
      data-agent-catalog-trigger="examination"
      disabled={operationPending || manualDrafts.failed}
      onClick={() => setComposerOpen(true)}
      size="sm"
      type="button"
      variant="outline"
    >
      <PlusIcon data-icon="inline-start" />
      {zh ? '添加功能检查' : 'Add examination'}
    </Button>
  )

  const entry = readOnly ? null : catalog.isPending ? (
    <Skeleton className="mt-3 h-24 w-full" />
  ) : catalog.isError ? (
    <Alert className="mt-3" variant="destructive">
      <AlertTitle>{zh ? '无法加载功能检查服务' : 'Unable to load functional examination services'}</AlertTitle>
      <AlertDescription>
        <Button onClick={() => void catalog.refetch()} size="sm" variant="outline">
          {zh ? '重试' : 'Retry'}
        </Button>
      </AlertDescription>
    </Alert>
  ) : (
    <section aria-label={zh ? '开具功能检查申请' : 'Prepare functional examination request'} className="flex min-w-0 flex-col gap-2">
      <OrderSetSelectorBar
        disabled={readOnly || operationPending}
        excludeKinds={['medication']}
        itemKinds={['examination']}
        locale={locale}
        onApply={(draft) => {
          const examItems = draft.items.filter(item => item.candidate?.kind === 'examination')
          const excludedIds = new Set(
            draft.items.flatMap(item => (
              item.kind === 'examination' && item.disposition === 'excluded' && item.matchedCatalogId !== null
                ? [item.matchedCatalogId]
                : []
            )),
          )
          let addedExam = 0
          let removedExam = 0
          if (examItems.length > 0 || excludedIds.size > 0) {
            manualDrafts.save((previous) => {
              const next = previous.filter(row => !excludedIds.has(row.value.serviceId))
              removedExam = previous.length - next.length
              for (const item of examItems) {
                const candidate = item.candidate
                if (candidate?.kind !== 'examination') continue
                if (next.some(row => row.value.serviceId === candidate.serviceId) || next.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) continue
                const matchedSvc = serviceById.get(candidate.serviceId)?.service
                const reviewed = reviewedInvestigationService(matchedSvc)
                next.push({
                  label: matchedSvc?.name ?? candidate.display,
                  value: {
                    serviceId: candidate.serviceId,
                    indication: candidate.indication,
                    ...(reviewed !== undefined ? { reviewedService: reviewed } : {}),
                  },
                })
                addedExam += 1
              }
              return next
            })
          }
          const lab = applyOrderSetLabDrafts(draft, labDrafts, labPreferences)
          return {
            addedCount: addedExam,
            ...(lab.added > 0
              ? { extraNote: zh ? `同时向「检验」待开清单加入 ${lab.added} 项` : `Also added ${lab.added} items to Laboratory pending list` }
              : {}),
            removedCount: removedExam + lab.removed,
            reviewCount: examItems.filter(item => item.disposition === 'needs-review').length + lab.review,
          }
        }}
        target={{ caseId: detail.caseId, scope: 'outpatient' }}
      />
      <div className="flex flex-wrap items-center gap-2">
        {rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT ? (
          <p className="text-xs text-muted-foreground">
            {zh
              ? `最多保留 ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} 项，请先开立或移除项目。`
              : `Keep at most ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} examinations; issue or remove one first.`}
          </p>
        ) : null}
        <AlertDialog onOpenChange={setDiscardOpen} open={discardOpen} pending={deleteDraftMutation.isPending}>
          <AlertDialogTrigger render={<Button disabled={operationPending} size="sm" type="button" variant="outline" />}>
            {zh ? '清空待开清单' : 'Discard pending examinations'}
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{zh ? '丢弃全部手动待开功能检查？' : 'Discard all manual pending examinations?'}</AlertDialogTitle>
              <AlertDialogDescription>
                {zh ? '将删除这些未提交输入，已经开立的申请不受影响。' : 'Discard the unsubmitted inputs. Issued requests remain.'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {deleteDraftMutation.isError ? (
              <p role="alert">{getWorkspaceErrorMessage(deleteDraftMutation.error, messages)}</p>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
              <AlertDialogAction disabled={deleteDraftMutation.isPending} onClick={discardAll}>
                {zh ? '确认清空' : 'Confirm discard'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {manualDrafts.failed ? (
        <Alert variant="destructive">
          <AlertTitle>{messages.operationFailed}</AlertTitle>
          <AlertDescription>
            {zh ? '待开清单无法保存或读取，已停止开立；请确认清空后再试。' : 'Pending storage is unavailable. Confirm discarding before continuing.'}
          </AlertDescription>
        </Alert>
      ) : null}
      {notice === '' ? null : <p role="alert">{notice}</p>}
      {deleteDraftMutation.isError ? (
        <Alert variant="destructive">
          <AlertTitle>{zh ? '草稿未移除' : 'Draft was not removed'}</AlertTitle>
          <AlertDescription>{getWorkspaceErrorMessage(deleteDraftMutation.error, messages)}</AlertDescription>
        </Alert>
      ) : null}
      <DoctorDraftEditorScope id={undefined} open={composerOpen}>
        {commit => (
          <ExaminationComposerDialog
            addedItems={rows.map(row => row.label)}
            draftPending={operationPending || manualDrafts.failed}
            locale={locale}
            notice={
              manualDrafts.failed
                ? (zh ? '待开清单无法保存，请保留输入并恢复浏览器存储后再试。' : 'Pending inputs could not be saved. Keep the input and restore browser storage.')
                : notice
            }
            onConfirm={({ indication, serviceId }) => {
              if (rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT && !rows.some(row => row.value.serviceId === serviceId)) {
                setNotice(zh
                  ? `最多保留 ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} 项，请先开立或移除项目。`
                  : `Keep at most ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} examinations; issue or remove one first.`)
                return false
              }
              const entry = serviceById.get(serviceId)
              if (entry === undefined || !entry.available) return false
              const reviewed = reviewedInvestigationService(entry.service)
              const saved = manualDrafts.save(previous => [
                ...previous.filter(row => row.value.serviceId !== serviceId),
                {
                  label: entry.service.name,
                  value: {
                    serviceId,
                    indication,
                    ...(reviewed !== undefined ? { reviewedService: reviewed } : {}),
                  },
                },
              ])
              if (saved) {
                setUnselectedIds(prev => prev.filter(id => id !== serviceId))
                setIssueSummary(null)
                commit()
                dismissDraftItem(serviceId)
                setNotice('')
              }
              return saved
            }}
            onOpenChange={setComposerOpen}
            open={composerOpen}
            services={catalog.data?.items}
          />
        )}
      </DoctorDraftEditorScope>
    </section>
  )

  const confirmDisabled =
    readOnly
    || effectiveOrderGate.blocked
    || operationPending
    || manualDrafts.failed
    || catalog.isFetching
    || selectedRows.length === 0

  const renderPackReadOnlyRow = (row: PackSuggestionRow) => {
    const addableOrder = row.tipOnly ? row.examinationOrder : undefined
    return (
      <PackPendingRow
        action={addableOrder === undefined ? null : (
          <Button
            disabled={operationPending || packDismiss.isPending || manualDrafts.failed}
            onClick={() => {
              if (rows.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT && !manualServiceIds.has(addableOrder.serviceId)) {
                setNotice(zh
                  ? `最多保留 ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} 项，请先开立或移除项目。`
                  : `Keep at most ${OUTPATIENT_INVESTIGATION_DRAFT_LIMIT} examinations; issue or remove one first.`)
                return
              }
              const matched = serviceById.get(addableOrder.serviceId)?.service
              const reviewed = addableOrder.reviewedService ?? reviewedInvestigationService(matched)
              const saved = manualDrafts.save(previous => [
                ...previous.filter(item => item.value.serviceId !== addableOrder.serviceId),
                {
                  label: matched?.name ?? row.label,
                  value: {
                    serviceId: addableOrder.serviceId,
                    indication: addableOrder.indication,
                    ...(reviewed !== undefined ? { reviewedService: reviewed } : {}),
                  },
                },
              ])
              if (saved) {
                setUnselectedIds(prev => prev.filter(id => id !== addableOrder.serviceId))
                setNotice('')
              }
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            {zh ? '加入待开具' : 'Add to pending orders'}
          </Button>
        )}
        dismissDisabled={packDismiss.isPending}
        key={row.key}
        locale={locale}
        onDismiss={row.dismiss === undefined ? undefined : () => dismissPackRow(row.key, row)}
        pack={pack}
        row={row}
      >
        {dismissFeedback(row.key, row)}
      </PackPendingRow>
    )
  }

  const packAdvisories = readOnly || packAdvisoryRows.length === 0 ? null : (
    <section aria-label={zh ? '专病提示' : 'Disease pack guidance'} className="min-w-0 rounded-lg border">
      <Collapsible defaultOpen key={detail.caseId}>
        <h4>
          <CollapsibleTrigger className="group flex w-full justify-between rounded-lg px-3 py-2.5 text-sm font-semibold hover:bg-muted">
            {zh ? '专病提示' : 'Disease pack guidance'}
            <ChevronDownIcon aria-hidden="true" className="size-4 text-muted-foreground group-aria-expanded:rotate-180" />
          </CollapsibleTrigger>
        </h4>
        <CollapsiblePanel className="flex flex-col gap-2 px-3 pb-3">
          {packAdvisoryRows.map(row => renderPackReadOnlyRow(row))}
        </CollapsiblePanel>
      </Collapsible>
    </section>
  )

  const pending = readOnly ? null : (
    <>
      <Card
        aria-label={zh ? '待开具功能检查' : 'Pending functional examinations'}
        className={issueSelectedMutation.isError ? 'min-w-0 border-dashed border-warning/60 bg-warning/10' : 'min-w-0 border-info/40 bg-info/10'}
        data-agent-phase="ready"
        role="region"
        size="sm"
      >
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <CardTitle>{zh ? '待开具功能检查' : 'Pending functional examinations'}</CardTitle>
          </div>
          <CardAction className="m-0">
            <div className="flex flex-wrap items-center gap-1.5">
              {catalog.isPending || catalog.isError ? null : addButton}
            </div>
          </CardAction>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-col gap-3">
          {issueSummary !== null ? (
            <p className="text-sm font-medium" role="status">
              {zh
                ? `已完成开具（成功 ${issueSummary.succeeded} 项），记录已更新。`
                : `Issued ${issueSummary.succeeded} item(s); records are up to date.`}
            </p>
          ) : null}
          {extractClinicalQualityError(issueSelectedMutation.error) ? (
            <ClinicalQualityBanner
              error={issueSelectedMutation.error}
              locale={locale}
              onSubmitOverride={clinicalOverride => issueSelectedMutation.mutate({ rowsToIssue: selectedRows, clinicalOverride })}
              pending={operationPending}
            />
          ) : issueSelectedMutation.isError ? (
            <Alert variant="destructive">
              <AlertDescription>{getWorkspaceErrorMessage(issueSelectedMutation.error, messages)}</AlertDescription>
            </Alert>
          ) : null}
          {displayRows.length === 0 ? (
            packReadOnlyRows.length > 0 || packSettledRows.length > 0 ? null : (
              <p className="text-xs text-muted-foreground">
                {zh ? '暂无可直接确认或开具的项目。' : 'No items are ready to confirm or issue.'}
              </p>
            )
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={operationPending}
                  onClick={() => setUnselectedIds([])}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '全选可办理项目' : 'Select all eligible items'}
                </Button>
                <Button
                  disabled={operationPending}
                  onClick={() => setUnselectedIds(displayRows.map(row => row.value.serviceId))}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '清空选择' : 'Clear selection'}
                </Button>
              </div>
              {displayRows.map((row) => {
                const unavail = rowUnavailableReason(row)
                const validIndication = imagingIndicationSchema.safeParse(row.value.indication).success
                const checked = unavail === undefined && validIndication && !unselectedSet.has(row.value.serviceId)
                const matchedService = serviceById.get(row.value.serviceId)?.service
                const price = row.value.reviewedService?.outpatientBilling ?? matchedService?.outpatientBilling ?? undefined
                const packRow = row.pack
                const removeLabel = (packRow === undefined || !row.isPackOnly ? undefined : packDismissLabel(packRow, zh)) ?? (zh ? '移除' : 'Remove')
                return (
                  <DoctorDraftItem enabled={!row.isPackOnly} id={row.value.serviceId} key={row.value.serviceId}>
                    <div
                      aria-label={row.label}
                      className={
                        unavail !== undefined
                          ? 'flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2.5 opacity-60 in-data-[agent-draft-source=assistant]:pr-14'
                          : 'flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2.5 in-data-[agent-draft-source=assistant]:pr-14'
                      }
                      role="group"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <Checkbox
                          aria-label={`${zh ? '选择' : 'Select '}${row.label}`}
                          checked={checked}
                          className="mt-0.5 shrink-0"
                          disabled={unavail !== undefined || !validIndication || operationPending}
                          onCheckedChange={(nextChecked) => {
                            setUnselectedIds(prev => (
                              nextChecked
                                ? prev.filter(id => id !== row.value.serviceId)
                                : [...prev.filter(id => id !== row.value.serviceId), row.value.serviceId]
                            ))
                          }}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="break-words font-medium">{row.label}</p>
                          <p className="break-words text-xs text-muted-foreground">
                            {row.isPackOnly && packRow?.subtitle ? packRow.subtitle : row.value.indication}
                          </p>
                          <InvestigationPrice locale={locale} presentation="inline" price={price} />
                          <PendingIndicationLine
                            catalogItemId={row.value.serviceId}
                            revision={detail.encounter.versionId}
                            scope={recommendationScope}
                            target={{ caseId: detail.caseId, kind: 'outpatient' }}
                          />
                          {packRow === undefined ? null : <PackExternalVerify codes={packRow.itemCodes} locale={locale} pack={pack} />}
                          {unavail === undefined ? null : (
                            <p className="mt-0.5 break-words text-xs text-destructive">{unavail}</p>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1">
                        {packRow === undefined ? null : (
                          <PackSourceTag
                            purposeZh={packRow.purposeZh}
                            titleZh={pack.packTitle(packRow.packId) ?? (zh ? '专病包' : 'Disease pack')}
                          />
                        )}
                        {row.isPackOnly ? null : (
                          <Badge variant="secondary">
                            {validIndication && unavail === undefined
                              ? (zh ? '已填写' : 'Entered')
                              : (zh ? '待补充' : 'Incomplete')}
                          </Badge>
                        )}
                        <Button
                          disabled={operationPending}
                          onClick={() => {
                            setEditError(false)
                            setEditingRow({
                              serviceId: row.value.serviceId,
                              label: row.label,
                              indication: row.value.indication,
                            })
                          }}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          {zh ? '调整' : 'Adjust'}
                        </Button>
                        {row.isPackOnly && packRow?.dismiss === undefined ? null : (
                          <Button
                            aria-label={row.isPackOnly ? `${removeLabel}${zh ? '' : ' '}${row.label}` : undefined}
                            disabled={operationPending || packDismiss.isPending}
                            onClick={() => {
                              if (row.isPackOnly && packRow !== undefined) {
                                dismissPackRow(packRow.key, packRow)
                                return
                              }
                              removeSingleRow(row)
                            }}
                            size="sm"
                            type="button"
                            variant="ghost"
                          >
                            {removeLabel}
                          </Button>
                        )}
                      </div>
                      {packRow === undefined ? null : dismissFeedback(packRow.key, packRow)}
                    </div>
                  </DoctorDraftItem>
                )
              })}
            </div>
          )}
          {packReadOnlyRows.map(row => renderPackReadOnlyRow(row))}
          <PackSettledRows locale={locale} pack={pack} rows={packSettledRows} />
          {packDismissedRows.map(row => (
            <PackDismissedLine
              data-pack-dismissed=""
              key={row.key}
              label={row.label}
              locale={locale}
              note={row.dismissedNoteZh ?? ''}
            />
          ))}
        </CardContent>
        <CardFooter className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <OutpatientOrderGateGuidance gate={effectiveOrderGate.blocked ? effectiveOrderGate : undefined} locale={locale} />
            <p className="text-xs text-muted-foreground">
              {zh ? `已选 ${selectedRows.length} 项` : `${selectedRows.length} selected`}
            </p>
          </div>
          <Button
            data-agent-confirm={zh ? '开具选中项目' : 'Issue selected orders'}
            data-clinical-confirm-target="issue-investigations"
            data-unavailable={confirmDisabled ? '' : undefined}
            disabled={confirmDisabled}
            onClick={() => issueSelectedMutation.mutate({ rowsToIssue: selectedRows })}
            type="button"
          >
            {issueSelectedMutation.isPending ? <Spinner aria-hidden="true" data-icon="inline-start" /> : null}
            {zh ? `开具选中项目（${selectedRows.length}）` : `Issue selected orders (${selectedRows.length})`}
          </Button>
        </CardFooter>
      </Card>
      {packAdvisories}
    </>
  )

  return (
    <section
      aria-labelledby={`${elementId}-heading`}
      className="flex min-w-0 flex-col gap-3 outline-none"
      id={elementId}
      tabIndex={-1}
    >
      <h3 className="sr-only" id={`${elementId}-heading`}>{zh ? '功能检查' : 'Functional examination'}</h3>
      {readOnly || selected === undefined || selected.status === 'cancelled' ? null : (
        <DoctorRecordReviewNotice
          authoredAt={selected.authoredAt}
          caseId={detail.caseId}
          locale={locale}
          onReview={() => {
            onSelectRequest(selected.id)
            requestAnimationFrame(() => {
              recordRef.current?.scrollIntoView({ block: 'nearest' })
              recordRef.current?.focus()
            })
          }}
        />
      )}
      <InvestigationRequestWorkspace
        actionRecords={
          actionContext ? (
            <OutpatientInvestigationActions
              context={actionContext}
              kind="examination"
              locale={locale}
              onSelectRequest={onSelectRequest}
              readOnly={readOnly}
              records={requests.map(request => ({
                request,
                title: request.service.name,
                statusLabel: statusLabel(request),
              }))}
              selectedRequestId={selected?.id}
            />
          ) : null
        }
        entry={entry}
        locale={locale}
        onSelectRequest={onSelectRequest}
        pending={pending}
        requests={requests.map(request => ({
          id: request.id,
          title: request.service.name,
          statusLabel: statusLabel(request),
          unread: request.status === 'reported',
          inProgress: ['issued', 'accepted', 'in-progress'].includes(request.status),
        }))}
        selectedRequestId={selected?.id}
      >
        {selected ? (
          <div
            aria-label={zh ? '功能检查申请详情' : 'Functional examination request details'}
            className="flex flex-col gap-3"
            ref={recordRef}
            role="region"
            tabIndex={-1}
          >
            <h4 className="font-semibold">{selected.service.name}</h4>
            <p className="text-sm text-muted-foreground">
              {selected.indication} · {statusLabel(selected)}
            </p>
            {selected.billing ? <InvestigationBilling billing={selected.billing} locale={locale} /> : null}
            {selected.generationError ? (
              <Alert variant="destructive">
                <AlertTitle>{zh ? '未取得报告' : 'No report'}</AlertTitle>
                <AlertDescription>
                  {goldenCaseUnprepopulatedErrorMessage(
                    selected.generationError.code,
                    zh ? 'zh-CN' : 'en-US',
                    selected.generationError.message,
                  ) ?? selected.generationError.message}
                </AlertDescription>
              </Alert>
            ) : null}
            {autoAck.error !== null ? (
              <Alert variant="destructive">
                <AlertTitle>{zh ? '报告自动已阅未完成' : 'Automatic report acknowledgement failed'}</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{getWorkspaceErrorMessage(autoAck.error, messages)}</span>
                  <Button disabled={autoAck.pending} onClick={autoAck.retry} size="sm" type="button" variant="outline">
                    {zh ? '重试已阅' : 'Retry acknowledgement'}
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
            {selected.report ? <ExaminationReportText locale={locale} report={selected.report} /> : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{zh ? '尚未开立功能检查' : 'No functional examination issued'}</p>
        )}
      </InvestigationRequestWorkspace>

      {/* Adjust pending functional examination indication dialog */}
      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setEditingRow(null)
            setEditError(false)
          }
        }}
        open={editingRow !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{zh ? '调整功能检查指征' : 'Adjust examination indication'}</DialogTitle>
            <DialogDescription>{editingRow?.label}</DialogDescription>
          </DialogHeader>
          {editingRow !== null ? (
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                if (!imagingIndicationSchema.safeParse(editingRow.indication).success) {
                  setEditError(true)
                  return
                }
                const trimmedIndication = editingRow.indication.trim()
                const matchedService = serviceById.get(editingRow.serviceId)?.service
                const packReviewed = packByServiceId.get(editingRow.serviceId)?.examinationOrder?.reviewedService
                const reviewed = packReviewed ?? reviewedInvestigationService(matchedService)
                const saved = manualDrafts.save((previous) => {
                  const exists = previous.some(row => row.value.serviceId === editingRow.serviceId)
                  if (exists) {
                    return previous.map(row => (
                      row.value.serviceId === editingRow.serviceId
                        ? { ...row, value: { ...row.value, indication: trimmedIndication } }
                        : row
                    ))
                  }
                  if (previous.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) return previous
                  return [
                    ...previous,
                    {
                      label: matchedService?.name ?? editingRow.label,
                      value: {
                        serviceId: editingRow.serviceId,
                        indication: trimmedIndication,
                        ...(reviewed !== undefined ? { reviewedService: reviewed } : {}),
                      },
                    },
                  ]
                })
                if (saved) {
                  dismissDraftItem(editingRow.serviceId)
                  setEditingRow(null)
                  setEditError(false)
                }
              }}
            >
              <Field>
                <FieldLabel htmlFor="examination-adjust-indication">{zh ? '检查指征' : 'Indication'}</FieldLabel>
                <Textarea
                  id="examination-adjust-indication"
                  maxLength={500}
                  onChange={event => {
                    setEditError(false)
                    setEditingRow(prev => (prev === null ? null : { ...prev, indication: event.target.value }))
                  }}
                  value={editingRow.indication}
                />
              </Field>
              {editError ? (
                <p className="text-sm text-destructive" role="alert">
                  {zh ? '请填写至少 2 个字的检查指征。' : 'Enter an indication with at least 2 characters.'}
                </p>
              ) : null}
              <DialogFooter>
                <DialogClose render={<Button type="button" variant="outline" />}>{messages.cancel}</DialogClose>
                <Button type="submit">{zh ? '保留本次调整' : 'Keep edits'}</Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Safe confirmation preview dialog when deleting a server-persisted examination draft */}
      <Dialog
        onOpenChange={(open) => {
          if (!open && !deleteDraftMutation.isPending) setDeleteReview(null)
        }}
        open={deleteReview !== null}
        pending={deleteDraftMutation.isPending}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{zh ? '删除功能检查草稿' : 'Delete examination draft'}</DialogTitle>
            <DialogDescription>
              {zh ? '核对当前患者的待开立草稿后确认删除。' : 'Review this patient’s draft before deleting it.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 p-4">
            <p>{detail.patient.name}</p>
            <strong>{deleteReview?.name}</strong>
            <p>{deleteReview?.indication}</p>
          </div>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>{zh ? '保留草稿' : 'Keep draft'}</DialogClose>
            <Button
              disabled={
                readOnly
                || deleteDraftMutation.isPending
                || deleteReview?.version !== state?.draftVersion
                || deleteReview?.encounterVersion !== detail.encounter.versionId
              }
              onClick={() => {
                if (deleteReview !== null) deleteDraftMutation.mutate(deleteReview.serviceId)
              }}
              variant="destructive"
            >
              <Trash2 aria-hidden="true" />
              {zh ? '确认删除草稿' : 'Confirm draft deletion'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
