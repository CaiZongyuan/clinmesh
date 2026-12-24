import { useImagingServices } from './outpatient-reference-queries.ts'
import { investigationProgress } from '../diagnostics/index.ts'
import { ListRowFieldDrafts } from '../clinical-proposal/index.ts'
import {
  serviceIndicationBatchItemSchema,
  type ChangesetAgentDraftEntry,
  type ServiceIndicationBatchItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { ImagingReport, ImagingRequest, ImagingServiceSnapshot, SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { ImagingViewState } from './imaging-view-state.ts'
import {
  ApiClientError,
  correctImagingReport,
  getImagingStudy,
  getImagingStudyBlock,
  newIdempotencyKey,
  resolveAdministratorRoleId,
} from '../../shell/api-client.ts'
import {
  ImagingViewerSlot,
  useIsPluginEnabled,
  type ImagingViewerSource,
} from '../../shell/plugin-registry.tsx'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import { InvestigationBilling, InvestigationPrice } from '../billing-drg/index.ts'
import { ReportText } from '../diagnostics/index.ts'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import type { OutpatientInvestigationActionContext } from '../diagnostics/index.ts'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
import { PendingIndicationLine } from '../cds/index.ts'
import {
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  filterSafeAgentDrafts,
  findOpenDraftGroup,
  latestTurnIdInGroup,
  resolveListRowDisplayDrafts,
} from '../clinical-proposal/index.ts'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { useReportViewerDisplay } from './use-report-viewer-display.ts'
import {
  InlineCatalogAddRow,
  type InlineCatalogOption,
  type InlineQuickChipItem,
} from './inline-order-grid.tsx'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'
import {
  DEFAULT_INLINE_INDICATION_EN,
  DEFAULT_INLINE_INDICATION_ZH,
  HighFrequencyInvestigationMatrix,
  InlineIndicationTextCell,
  InlineInvestigationTable,
  formatInlinePriceFen,
  type InlineInvestigationAdoptedRow,
  type InlineInvestigationAgentRow,
  type InvestigationMatrixGroup,
  type InvestigationMatrixItem,
  type SpecimenFooterEntry,
} from './outpatient-inline-investigation-grid.tsx'

interface ImagingRequestState {
  draft?: { indication: string; service: ImagingServiceSnapshot } | undefined
  draftVersion: number
  requests: ImagingRequest[]
}

export { useImagingViewState, type ImagingViewState } from './imaging-view-state.ts'

export type ImagingSummaryInsertion = 'duplicate' | 'inserted' | 'too-long'

export interface ImagingPageActions {
  /** 当前账号兼有管理员岗位时才能更正报告。 */
  canCorrect: boolean
  hasSignedRecord?: boolean | undefined
  onChanged: () => Promise<unknown> | void
  /** 把报告摘要插入未签病历或进行中就诊的病历修订草稿；只读时不提供。 */
  onInsertSummary?: ((request: ImagingRequest, report: ImagingReport) => ImagingSummaryInsertion) | undefined
  onNavigateToRecord?: (() => void) | undefined
  session?: SessionContext | undefined
  view: ImagingViewState
}

const summaryInsertionLabels: Record<ImagingSummaryInsertion, [string, string]> = {
  duplicate: ['病历中已有这一版报告的摘要，未重复插入。', 'This report version is already in the clinical document.'],
  inserted: ['已插入病历“辅助检查”，签署病历时一并保存。', 'Inserted into the clinical document; it is saved when the document is signed.'],
  'too-long': ['病历“辅助检查”已接近长度上限，未插入。', 'The clinical document field is near its length limit; nothing was inserted.'],
}



/** 管理员更正表单：只选择同一素材另一份已复核发布的报告内容修订，不接受自由改写。 */
function ImagingReportCorrection({ locale, onChanged, report, request, session }: {
  locale: WorkspaceLocale
  onChanged: () => Promise<unknown> | void
  report: ImagingReport
  request: ImagingRequest
  session?: SessionContext | undefined
}) {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const [reportRevision, setReportRevision] = useState('')
  const [reason, setReason] = useState('')
  const correction = useMutation({
    mutationFn: () => {
      if (session === undefined) {
        return Promise.reject(new ApiClientError(403, 'ROLE_NOT_ALLOWED', 'An administrator role is required'))
      }
      const administratorRoleId = resolveAdministratorRoleId(session)
      return correctImagingReport(
        request,
        report,
        { reason: reason.trim(), reportRevision: Number(reportRevision) },
        newIdempotencyKey(),
        { practitionerRoleId: administratorRoleId },
      )
    },
    onSettled: () => onChanged(),
  })
  const idPrefix = `imaging-correction-${request.id}`
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-xs text-muted-foreground">{zh ? '更正报告（管理员）' : 'Correct report (administrator)'}</summary>
      <div className="mt-2 grid gap-2">
        <p className="text-xs text-muted-foreground">
          {zh
            ? '更正会按所选的报告内容修订重新签发报告，原报告与原确认保留。可选修订见“影像覆盖清单”中该素材的复核预览。'
            : 'A correction reissues the report from the selected reviewed revision; the earlier report and acknowledgement are kept.'}
        </p>
        <div>
          <label className="text-xs text-muted-foreground" htmlFor={`${idPrefix}-revision`}>{zh ? '报告内容修订号' : 'Report content revision'}</label>
          <Input
            id={`${idPrefix}-revision`}
            min={1}
            onChange={event => setReportRevision(event.target.value)}
            type="number"
            value={reportRevision}
          />
        </div>
        <div>
          <label className="text-xs text-muted-foreground" htmlFor={`${idPrefix}-reason`}>{zh ? '更正原因' : 'Reason'}</label>
          <Textarea id={`${idPrefix}-reason`} maxLength={500} onChange={event => setReason(event.target.value)} value={reason} />
        </div>
        <div>
          <Button
            data-agent-confirm={zh ? '提交更正' : 'Submit correction'}
            disabled={!/^[1-9]\d*$/.test(reportRevision) || reason.trim().length < 2 || correction.isPending}
            onClick={() => correction.mutate()}
            size="sm"
            variant="outline"
          >
            {zh ? '提交更正' : 'Submit correction'}
          </Button>
        </div>
        {correction.isError ? (
          <Alert variant="destructive">
            <AlertTitle>{zh ? '报告未更正' : 'The report was not corrected'}</AlertTitle>
            <AlertDescription>{getWorkspaceErrorMessage(correction.error, messages)}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </details>
  )
}

/** 一条放射申请：状态、报告、影像入口，以及进行中病例的取消、重试与复核。 */
function ImagingRequestItem({ actionContext, actions, active, locale, request, selectedReportId }: {
  actionContext?: OutpatientInvestigationActionContext | undefined
  actions: ImagingPageActions
  active: boolean
  locale: WorkspaceLocale
  readOnly: boolean
  request: ImagingRequest
  selectedReportId?: string | undefined
}) {
  const zh = locale === 'zh-CN'
  const imagingViewerEnabled = useIsPluginEnabled('imaging-viewer')
  const { onChanged, onInsertSummary, view } = actions
  const [summaryInsertion, setSummaryInsertion] = useState<ImagingSummaryInsertion>()
  const viewerOpen = imagingViewerEnabled && active && view.isOpen(request.id)
  const diagnosticReportId = request.report?.diagnosticReportId
  const studyId = request.report?.studyId
  const displayIdentity = JSON.stringify([diagnosticReportId, request.report?.diagnosticReportVersion, studyId])
  const study = useQuery({
    enabled: viewerOpen && studyId !== undefined,
    gcTime: 0,
    queryFn: ({ signal }) => getImagingStudy(studyId!, signal),
    queryKey: ['imaging-study', studyId ?? 'none'],
  })
  // 显示过影像之后检查又报告不可读时（例如重新读取发现像素缺失），不再开放复核。
  const source = useMemo<ImagingViewerSource | undefined>(() => study.data === undefined || studyId === undefined
    ? undefined
    : { loadBlock: (path, signal) => getImagingStudyBlock(studyId, path, signal), study: study.data },
  [study.data, studyId])
  const viewerMounted = viewerOpen && !study.isPending && !study.isError && source !== undefined
  const display = useReportViewerDisplay(displayIdentity, viewerMounted ? source : undefined)
  const handleFrameShown = useCallback(() => {
    if (diagnosticReportId !== undefined && display.markShown()) view.markShown(diagnosticReportId)
  }, [diagnosticReportId, display.markShown, view])
  return (
    <li className="border-t py-3">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-sm font-medium">{request.service.name}</strong>
        <Badge variant={request.status === 'acknowledged' ? 'success' : request.status === 'generation-failed' ? 'warning' : 'outline'}>
          {investigationProgress(request, actionContext, locale).statusLabel}
        </Badge>
        <span className="text-xs text-muted-foreground">{zh ? '指征：' : 'Indication: '}{request.indication}</span>
      </div>
      <InvestigationBilling billing={request.billing} locale={locale} />
      {request.status === 'generation-failed' ? (
        <p className="mt-2 text-sm text-muted-foreground">
          {zh ? '本次检查没有取得结果，未生成报告。可以重试，或取消该申请。' : 'This examination produced no result and no report. Retry or cancel the request.'}
        </p>
      ) : null}
      {request.report === undefined ? null : (
        <>
          <ReportText locale={locale} report={request.report} />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {actionContext?.onRead && request.report && <Button size="sm" variant="outline"
              onClick={() => actionContext.onRead?.(request.report!.diagnosticReportId)}>{locale === 'zh-CN' ? '阅读' : 'Read'}</Button>}
            {imagingViewerEnabled ? (
              <Button onClick={() => view.setOpen(request.id, !viewerOpen)} size="sm" variant="outline">
                {viewerOpen ? (zh ? '收起影像' : 'Hide images') : (zh ? '打开影像' : 'Open images')}
              </Button>
            ) : null}
            {onInsertSummary === undefined ? null : (
              <Button onClick={() => setSummaryInsertion(onInsertSummary(request, request.report!))} size="sm" variant="outline">
                {zh ? '摘要插入病历' : 'Insert summary into record'}
              </Button>
            )}

          </div>
          {summaryInsertion === undefined ? null : actions.hasSignedRecord === true && summaryInsertion === 'inserted' ? (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status">
              <span>{zh ? '已写入病历修订草稿（辅助检查），请前往病历记录提交修订签名。' : 'Saved to the clinical document revision draft (Auxiliary examination). Submit a signed revision in Medical record.'}</span>
              {actions.onNavigateToRecord === undefined ? null : (
                <Button onClick={actions.onNavigateToRecord} size="sm" type="button" variant="outline">
                  {zh ? '前往病历修订' : 'Open record revision'}
                </Button>
              )}
            </div>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground" role="status">{summaryInsertionLabels[summaryInsertion][zh ? 0 : 1]}</p>
          )}
          {!viewerOpen ? null : study.isPending ? <Skeleton className="mt-2 h-40 w-full" /> : study.isError || source === undefined ? (
            <Alert className="mt-2" variant="destructive">
              <AlertTitle>{zh ? '无法打开影像' : 'Unable to open the images'}</AlertTitle>
              <AlertDescription>
                <Button onClick={() => void study.refetch()} size="sm" variant="outline">{zh ? '重试' : 'Retry'}</Button>
              </AlertDescription>
            </Alert>
          ) : (
            <div className="mt-2">
              <ImagingViewerSlot key={display.generation} locale={locale} onFrameShown={handleFrameShown} source={source} />
            </div>
          )}
          {request.previousReports.length === 0 ? null : (
            <details className="mt-2" open={request.previousReports.some(report => report.diagnosticReportId === selectedReportId) ? true : undefined}>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                {zh ? `历史报告 · ${request.previousReports.length}` : `Earlier reports · ${request.previousReports.length}`}
              </summary>
              {request.previousReports.map(report => <ReportText key={report.diagnosticReportId} locale={locale} report={report} />)}
            </details>
          )}
          {actions.canCorrect
            ? <ImagingReportCorrection locale={locale} onChanged={onChanged} report={request.report} request={request} session={actions.session} />
            : null}
        </>
      )}

    </li>
  )
}

/** 放射申请列表；已完诊病例以只读方式复用。 */
export function ImagingRequestList({ actionContext, actions, active = true, locale, readOnly, requests, selectedReportId }: {
  actionContext?: OutpatientInvestigationActionContext | undefined
  actions: ImagingPageActions
  active?: boolean | undefined
  locale: WorkspaceLocale
  readOnly: boolean
  requests: ImagingRequest[]
  selectedReportId?: string | undefined
}) {
  if (requests.length === 0) return null
  return (
    <ul>
      {requests.map(request => (
        <ImagingRequestItem
          actionContext={actionContext}
          actions={actions}
          active={active}
          key={`${request.id}:${request.report?.diagnosticReportId ?? 'none'}`}
          locale={locale}
          readOnly={readOnly}
          request={request}
          selectedReportId={selectedReportId}
        />
      ))}
    </ul>
  )
}

/** 放射目录与申请管理：高频矩阵 + 行内可变表格；报告与阅片只展示当前选中的正式申请。 */
export function ImagingPage({
  actions, active = true, caseId, elementId, encounter: _encounter, locale, readOnly, recommendationRevision, recommendationScope,
  state, selectedRequestId, onSelectRequest, selectedReportId, actionContext, orderGate,
}: {
  actions: ImagingPageActions
  actionContext?: OutpatientInvestigationActionContext | undefined
  active?: boolean | undefined
  editDraft?: boolean | undefined
  caseId: string
  elementId: string
  encounter: { id: string; versionId: string }
  locale: WorkspaceLocale
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  readOnly: boolean
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  state: ImagingRequestState | undefined
  selectedRequestId?: string | undefined
  onSelectRequest?: ((id: string) => void) | undefined
  selectedReportId?: string | undefined
}) {
  const dismissDraftItem = useDoctorDraftItemEdit()
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const changesetContext = useOutpatientChangeset()
  const controller = changesetContext?.controller
  const previewResult = changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)
  const effectiveReadOnly = readOnly || !clinicalProposalEnabled || controller === undefined

  const imagingGroup = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'imaging')
  const previewGroup = imagingGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === imagingGroup.groupId)

  const adoptedItems = useMemo<ServiceIndicationBatchItem[]>(() => {
    const rawItems = imagingGroup?.payload.items
    if (!Array.isArray(rawItems)) return []
    const parsed: ServiceIndicationBatchItem[] = []
    for (const raw of rawItems) {
      const result = serviceIndicationBatchItemSchema.safeParse(raw)
      if (result.success) parsed.push(result.data)
    }
    return parsed
  }, [imagingGroup?.payload.items])

  const safeDrafts = useMemo(
    () => resolveListRowDisplayDrafts(imagingGroup),
    [imagingGroup],
  )
  const unadoptedCount = countSafeUnadoptedDraftsInGroup(imagingGroup)

  const requests = state?.requests ?? []
  const hasReturnedReports = requests.some(request => request.report !== undefined)
  const [matrixOpen, setMatrixOpen] = useState(!hasReturnedReports)
  const [searchInput, setSearchInput] = useState('')
  const [notice, setNotice] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const [localSelectedRequestId, setLocalSelectedRequestId] = useState<string>()
  const selectRequest = (id: string): void => {
    setLocalSelectedRequestId(id)
    onSelectRequest?.(id)
  }
  const selectedRequest = requests.find(request => request.id === (selectedRequestId ?? localSelectedRequestId)) ?? requests[0]
  const recordRef = useRef<HTMLDivElement>(null)
  const services = useImagingServices(caseId, active && !effectiveReadOnly)
  const serviceEntries = services.data?.items ?? []
  const serviceById = useMemo(
    () => new Map(serviceEntries.map(item => [item.service.id, item.service])),
    [serviceEntries],
  )
  const adoptedByServiceId = useMemo(
    () => new Map(adoptedItems.map(item => [item.serviceId, item])),
    [adoptedItems],
  )
  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const defaultIndication = zh ? DEFAULT_INLINE_INDICATION_ZH : DEFAULT_INLINE_INDICATION_EN

  const upsertImagingItem = async (
    serviceId: string,
    indication: string,
    expectedRev?: number,
  ): Promise<{ readonly ok: boolean; readonly conflict?: boolean }> => {
    if (controller === undefined || effectiveReadOnly || indication.trim().length < 2) return { ok: false }
    const existing = adoptedByServiceId.get(serviceId)
    if (existing === undefined) {
      const entry = serviceEntries.find(item => item.service.id === serviceId)
      if (entry !== undefined && !entry.available) return { ok: false }
    }
    if (adoptedItems.length >= 8 && existing === undefined) {
      setNotice(zh ? '最多保留 8 项，请先签批或移除项目。' : 'Keep at most eight examinations; sign or remove one first.')
      return { ok: false }
    }
    const rowId = existing?.rowId ?? buildSafeChangesetRowId('img', serviceId)
    setEditError(null)
    setNotice('')
    try {
      await controller.enqueueEdit([
        {
          groupKind: 'investigation-batch',
          investigationKind: 'imaging',
          action: 'patch',
          operations: [
            {
              kind: 'upsert-row',
              fieldPath: 'investigation.items',
              rowId,
              value: {
                rowId,
                serviceId,
                indication: indication.trim(),
              },
            },
          ],
        },
      ], expectedRev === undefined ? undefined : { expectedRev })
      dismissDraftItem(serviceId)
      return { ok: true }
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      return { ok: false, conflict: error instanceof ApiClientError && error.status === 409 }
    }
  }

  const removeImagingRow = async (rowId: string) => {
    if (controller === undefined || effectiveReadOnly) return
    setEditError(null)
    setNotice('')
    const remaining = adoptedItems.filter(item => item.rowId !== rowId)
    try {
      await controller.enqueueEdit([
        remaining.length === 0 && unadoptedCount === 0
          ? { groupKind: 'investigation-batch', investigationKind: 'imaging', action: 'discard-group' }
          : {
              groupKind: 'investigation-batch',
              investigationKind: 'imaging',
              action: 'patch',
              operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId }],
            },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const discardAllImaging = async () => {
    if (controller === undefined || effectiveReadOnly) return
    setEditError(null)
    setNotice('')
    try {
      await controller.enqueueEdit([
        { groupKind: 'investigation-batch', investigationKind: 'imaging', action: 'discard-group' },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const matrixGroups = useMemo<InvestigationMatrixGroup[]>(() => {
    if (serviceEntries.length === 0) return []
    const items: InvestigationMatrixItem[] = serviceEntries.slice(0, 12).map(({ available, service }) => {
      const checked = adoptedByServiceId.has(service.id)
      return {
        id: service.id,
        kind: 'imaging',
        name: service.name,
        code: service.code,
        checked,
        priceFen: service.outpatientBilling?.priceFen,
        disabled: !available || (!checked && adoptedItems.length >= 8),
        disabledReason: !available ? (zh ? '本院当前未开展' : 'Not currently available') : undefined,
      }
    })
    return [{
      id: 'imaging-common',
      title: zh ? '高频放射检查' : 'Imaging examinations',
      items,
    }]
  }, [adoptedByServiceId, adoptedItems.length, serviceEntries, zh])

  const handleToggleMatrixItem = (tile: InvestigationMatrixItem) => {
    if (effectiveReadOnly || mutationPending) return
    const existing = adoptedByServiceId.get(tile.id)
    if (existing !== undefined) {
      void removeImagingRow(existing.rowId)
      return
    }
    void upsertImagingItem(tile.id, defaultIndication)
  }

  const autocompleteOptions = useMemo<InlineCatalogOption<{ available: boolean; service: ImagingServiceSnapshot }>[]>(() => {
    const trimmed = searchInput.trim()
    const filtered = trimmed === ''
      ? serviceEntries
      : serviceEntries.filter(({ service }) => matchesInlineCatalogQuery(trimmed, [
          service.name,
          service.code,
          service.bodySite,
          service.method,
          service.modality,
          service.department,
        ]))
    return filtered.map((entry) => {
      const alreadyAdded = adoptedByServiceId.has(entry.service.id)
      return {
        id: entry.service.id,
        label: entry.service.name,
        code: entry.service.code,
        secondary: `${entry.service.bodySite} · ${entry.service.method}`,
        trailing: entry.service.outpatientBilling !== undefined ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {formatInlinePriceFen(entry.service.outpatientBilling.priceFen)}
          </span>
        ) : undefined,
        badge: !entry.available
          ? { text: zh ? '本院当前未开展' : 'Unavailable', variant: 'warning' }
          : alreadyAdded
            ? { text: zh ? '已加入' : 'Added', variant: 'secondary' }
            : undefined,
        disabled: !entry.available || alreadyAdded,
        item: entry,
      }
    })
  }, [adoptedByServiceId, searchInput, serviceEntries, zh])

  const quickStripItems = useMemo<InlineQuickChipItem[]>(() => (
    serviceEntries
      .filter(entry => entry.available && !adoptedByServiceId.has(entry.service.id))
      .slice(0, 6)
      .map(entry => ({
        id: entry.service.id,
        label: entry.service.name,
        disabled: adoptedItems.length >= 8,
      }))
  ), [adoptedByServiceId, adoptedItems.length, serviceEntries])

  const safeGroupDrafts = imagingGroup === undefined ? [] : filterSafeAgentDrafts(imagingGroup.groupKind, imagingGroup.agentDrafts)
  const agentAddRows: InlineInvestigationAgentRow[] = safeDrafts
    .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
    .flatMap((draft: ChangesetAgentDraftEntry) => {
      if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return []
      const rec = draft.value as Record<string, unknown>
      const rowId = typeof rec.rowId === 'string' && rec.rowId.trim().length > 0
        ? rec.rowId.trim()
        : draft.rowId ?? buildSafeChangesetRowId('img-agent', draft.draftId)
      const parsed = serviceIndicationBatchItemSchema.safeParse({ ...rec, rowId })
      if (!parsed.success) return []
      const svc = serviceById.get(parsed.data.serviceId)
      return [{
        draft,
        rowId: parsed.data.rowId,
        kind: 'imaging' as const,
        title: svc?.name ?? parsed.data.serviceId,
        subtitle: parsed.data.indication,
        extra: <InvestigationPrice locale={locale} presentation="inline" price={svc?.outpatientBilling ?? undefined} />,
        issues: extractRowIssues({ rowId: parsed.data.rowId, draft, previewGroup }),
        onAdopt: (confirmStale: boolean) => {
          if (imagingGroup !== undefined) {
            controller?.adoptMutation.mutate({
              scope: 'entry',
              groupId: imagingGroup.groupId,
              draftId: draft.draftId,
              ...(confirmStale ? { confirmStale: true } : {}),
            })
          }
        },
        onDismiss: () => {
          if (imagingGroup) controller?.dismissDraft(imagingGroup.groupId, draft.draftId)
        },
      }]
    })

  const incompleteDrafts = safeGroupDrafts.filter(draft => draft.precheck.status === 'blocked'
    || (draft.kind === 'list-add' && !agentAddRows.some(row => row.draft.draftId === draft.draftId)))
  const availableDrafts = safeGroupDrafts.filter(draft => !incompleteDrafts.includes(draft))
  const eligibleDrafts = availableDrafts.filter(draft => !draft.stale && !draft.committedRow)
  const visibleAgentAddRows = agentAddRows.filter(row => availableDrafts.some(draft => draft.draftId === row.draft.draftId))
  const expiredRemovals = availableDrafts.filter(draft => draft.kind === 'list-remove' && draft.committedRow)
  const removeDraftByRowId = new Map<string, ChangesetAgentDraftEntry>()
  for (const draft of availableDrafts) {
    if (draft.kind === 'list-remove' && !draft.committedRow && draft.rowId !== undefined) {
      removeDraftByRowId.set(draft.rowId, draft)
    }
  }
  const latestTurnId = latestTurnIdInGroup(imagingGroup)
  const adoptionError = imagingGroup && controller?.adoptMutation.variables?.groupId === imagingGroup.groupId
    ? controller.adoptMutation.error?.message
    : undefined

  const adoptedRows: InlineInvestigationAdoptedRow[] = adoptedItems.map((item) => {
    const svc = serviceById.get(item.serviceId)
    const title = svc?.name ?? item.serviceId
    const removeDraft = removeDraftByRowId.get(item.rowId)
    return {
      rowId: item.rowId,
      kind: 'imaging',
      title,
      code: svc?.code,
      specimenText: svc ? `${svc.bodySite} · ${svc.modality}` : (zh ? '放射科' : 'Radiology'),
      tatOrMethodText: svc?.method,
      priceNode: svc?.outpatientBilling ? (
        <InvestigationPrice locale={locale} presentation="inline" price={svc.outpatientBilling} />
      ) : undefined,
      indicationNode: effectiveReadOnly ? (
        <span className="text-xs text-muted-foreground break-words">{item.indication}</span>
      ) : (
        <InlineIndicationTextCell
          changesetRev={controller?.changeset?.rev ?? 0}
          disabled={mutationPending}
          itemName={title}
          locale={locale}
          onCommit={(next, opts) => upsertImagingItem(item.serviceId, next, opts.expectedRev)}
          value={item.indication}
        />
      ),
      extra: (
        <>
          <ListRowFieldDrafts group={imagingGroup} rowId={item.rowId} controller={controller} locale={locale} disabled={effectiveReadOnly} previewGroup={previewGroup} />
          <PendingIndicationLine
            catalogItemId={item.serviceId}
            revision={recommendationRevision}
            scope={recommendationScope}
            target={{ caseId, kind: 'outpatient' }}
          />
        </>
      ),
      previewGroup,
      removeDraft,
      onRemove: () => { void removeImagingRow(item.rowId) },
      onAdoptRemove: removeDraft === undefined ? undefined : (confirmStale: boolean) => {
        if (imagingGroup !== undefined) {
          controller?.adoptMutation.mutate({
            scope: 'entry',
            groupId: imagingGroup.groupId,
            draftId: removeDraft.draftId,
            ...(confirmStale ? { confirmStale: true } : {}),
          })
        }
      },
      onDismissRemove: removeDraft === undefined ? undefined : () => {
        if (imagingGroup) controller?.dismissDraft(imagingGroup.groupId, removeDraft.draftId)
      },
    }
  })

  const footerEntries: SpecimenFooterEntry[] = adoptedItems.map((item) => {
    const svc = serviceById.get(item.serviceId)
    return {
      id: item.rowId,
      kind: 'imaging',
      departmentLabel: svc?.department ?? (zh ? '放射科' : 'Radiology'),
      priceFen: svc?.outpatientBilling?.priceFen,
    }
  })

  const addRowControl = services.isError ? (
    <Alert variant="destructive">
      <AlertTitle>{zh ? '无法加载放射服务' : 'Unable to load imaging services'}</AlertTitle>
      <AlertDescription>
        <Button onClick={() => void services.refetch()} size="sm" variant="outline">{zh ? '重试' : 'Retry'}</Button>
      </AlertDescription>
    </Alert>
  ) : (
    <InlineCatalogAddRow
      agentResponsibility
      catalogType="investigation"
      disabled={mutationPending || services.isPending}
      emptyText={zh ? '没有匹配的放射检查' : 'No matching imaging examinations'}
      headerHint={zh ? '放射检查目录（拼音 / 名称 / 部位 / 方式）' : 'Imaging catalog (name / site / method)'}
      inputAriaLabel={zh ? '搜索并添加放射检查' : 'Search and add imaging examination'}
      items={autocompleteOptions}
      loading={services.isPending || services.isFetching}
      onRetry={() => { void services.refetch() }}
      onSelect={async entry => entry.available ? (await upsertImagingItem(entry.service.id, defaultIndication)).ok : false}
      onValueChange={setSearchInput}
      placeholder={zh ? '输入放射检查名称、拼音、部位或方式，回车加入后行内填指征…' : 'Search imaging name, site, or method, Enter to add…'}
      retryLabel={zh ? '重试' : 'Retry'}
      value={searchInput}
    />
  )

  const entry = effectiveReadOnly ? null : (
    <div className="flex min-w-0 flex-col gap-2.5" data-changeset-section="imaging">
      {services.isPending ? <Skeleton className="h-24 w-full" /> : null}
      {matrixOpen && matrixGroups.length > 0 ? (
        <HighFrequencyInvestigationMatrix
          disabled={mutationPending}
          groups={matrixGroups}
          locale={locale}
          onToggle={handleToggleMatrixItem}
        />
      ) : null}
    </div>
  )

  const pending = (
    <section
      aria-label={zh ? '待签批放射检查' : 'Pending imaging examinations'}
      className="flex min-w-0 flex-col gap-2.5"
      data-changeset-investigation="imaging"
    >
      <InlineInvestigationTable
        addRowControl={addRowControl}
        adoptedRows={adoptedRows}
        agentAddRows={visibleAgentAddRows}
        capCountText={zh ? `待签 ${adoptedItems.length} / 8` : `${adoptedItems.length} / 8 pending`}
        emptyText={zh ? '暂无待签批放射检查' : 'No pending imaging examinations'}
        errorMessage={editError ?? adoptionError ?? null}
        expiredRemovals={expiredRemovals}
        footerEntries={footerEntries}
        incompleteDrafts={incompleteDrafts}
        locale={locale}
        matrixOpen={matrixOpen}
        matrixToggleAvailable={matrixGroups.length > 0}
        notice={notice}
        onAdoptAll={() => {
          if (imagingGroup && eligibleDrafts.length > 0) {
            controller?.adoptMutation.mutate({
              scope: 'section',
              groupId: imagingGroup.groupId,
              draftIds: eligibleDrafts.map(draft => draft.draftId),
            })
          }
        }}
        onDiscardAll={() => { void discardAllImaging() }}
        onDismissExpiredRemoval={draft => { if (imagingGroup) controller?.dismissDraft(imagingGroup.groupId, draft.draftId) }}
        onDismissIncomplete={draft => { if (imagingGroup) controller?.dismissDraft(imagingGroup.groupId, draft.draftId) }}
        onQuickPick={id => { void upsertImagingItem(id, defaultIndication) }}
        onToggleMatrix={() => setMatrixOpen(current => !current)}
        onUndoTurn={turnId => { controller?.dismissMutation.mutate({ mode: 'turn', turnId }) }}
        pending={mutationPending}
        quickItems={quickStripItems}
        readOnly={effectiveReadOnly}
        sectionDraftToolbarProps={{
          adoptAllLabel: eligibleDrafts.every(draft => draft.kind === 'list-add') ? (zh ? '全部加入' : 'Add all') : (zh ? '全部采纳' : 'Adopt all'),
          hasNonStaleDrafts: eligibleDrafts.length > 0,
          latestTurnId,
          unadoptedCount: eligibleDrafts.length,
        }}
      />
      {effectiveReadOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} />}
    </section>
  )
  return (
    <section aria-labelledby={`${elementId}-heading`} className="flex min-w-0 flex-col gap-3 outline-none" id={elementId} tabIndex={-1}>
      <h3 className="sr-only" id={`${elementId}-heading`}>{zh ? '放射检查' : 'Imaging'}</h3>
      {readOnly || selectedRequest === undefined || selectedRequest.status === 'cancelled' ? null : <DoctorRecordReviewNotice caseId={caseId}
        authoredAt={selectedRequest.authoredAt} locale={locale} onReview={() => {
          selectRequest(selectedRequest.id)
          requestAnimationFrame(() => { recordRef.current?.scrollIntoView({ block: 'nearest' }); recordRef.current?.focus() })
        }} />}
      <InvestigationRequestWorkspace
        entry={entry} pending={pending}
        locale={locale}
        onSelectRequest={selectRequest}
        requests={requests.map(request => ({
          id: request.id,
          title: request.service.name,
          ...investigationProgress(request, actionContext, locale),
          inProgress: request.status === 'issued' || request.status === 'accepted' || request.status === 'in-progress',
        }))}
        selectedRequestId={selectedRequest?.id}
      >
        {selectedRequest === undefined ? null : <div aria-label={zh ? '放射申请详情' : 'Imaging request details'} role="region" ref={recordRef} tabIndex={-1}>
          <ImagingRequestList actionContext={actionContext} actions={actions} active={active} locale={locale} readOnly={readOnly} requests={[selectedRequest]} selectedReportId={selectedReportId} />
        </div>}
      </InvestigationRequestWorkspace>
    </section>
  )
}
