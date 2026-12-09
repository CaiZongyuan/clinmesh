import {
  serviceIndicationBatchItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetSignPreviewResult,
  type EditGroupInput,
  type ServiceIndicationBatchItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { DoctorCaseDetail, ExaminationRequest } from '@clinmesh/contracts/his'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useQuery } from '@tanstack/react-query'
import { PlusIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { getCaseExaminationServices } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InvestigationBilling, InvestigationPrice } from '../billing-drg/index.ts'
import { PendingIndicationLine } from '../cds/index.ts'
import {
  countSafeUnadoptedDraftsInGroup,
  filterSafeAgentDrafts,
  findOpenDraftGroup,
  type ClinicalChangesetController,
} from '../clinical-proposal/index.ts'
import {
  ExaminationReportText,
  OutpatientInvestigationActions,
  goldenCaseUnprepopulatedErrorMessage,
  type OutpatientInvestigationActionContext,
} from '../diagnostics/index.ts'
import { OrderSetSelectorBar } from '../pharmacy/index.ts'
import { InvestigationRequestWorkspace } from './investigation-request-workspace.tsx'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { OutpatientInvestigationDraftList } from './outpatient-investigation-draft-list.tsx'
import { OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'

function parseAdoptedExamItems(rawItems: unknown): ServiceIndicationBatchItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: ServiceIndicationBatchItem[] = []
  for (const raw of rawItems) {
    const parsed = serviceIndicationBatchItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items
}

function parseAgentExamItem(draft: ChangesetAgentDraftEntry): ServiceIndicationBatchItem | undefined {
  if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return undefined
  const rec = draft.value as Record<string, unknown>
  const rowId = typeof rec.rowId === 'string' && rec.rowId.trim().length > 0
    ? rec.rowId.trim()
    : draft.rowId ?? buildSafeChangesetRowId('exam-agent', draft.draftId)
  const parsed = serviceIndicationBatchItemSchema.safeParse({ ...rec, rowId })
  return parsed.success ? parsed.data : undefined
}

export function ExaminationPage({
  detail,
  locale,
  readOnly: propReadOnly,
  active,
  elementId,
  actionContext,
  changesetController: propChangesetController,
  orderGate,
  previewResult: propPreviewResult,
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
  changesetController?: ClinicalChangesetController | undefined
  previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  orderGate?: OutpatientOrderPrerequisiteGate | undefined
  recommendationScope?: string | undefined
  selectedRequestId?: string | undefined
  onSelectRequest: (id: string) => void
}) {
  const zh = locale === 'zh-CN'
  const state = detail.examinationRequests
  const messages = getWorkspaceMessages(locale)
  const changesetContext = useOutpatientChangeset()
  const controller = propChangesetController ?? changesetContext?.controller
  const previewResult = propPreviewResult ?? changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)
  const readOnly = propReadOnly || !clinicalProposalEnabled || controller === undefined

  const examGroup = findOpenDraftGroup(controller?.changeset, 'investigation-batch', 'examination')
  const previewGroup = examGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === examGroup.groupId)

  const adoptedItems = useMemo(() => parseAdoptedExamItems(examGroup?.payload.items), [examGroup?.payload.items])
  const safeDrafts = useMemo(
    () => (examGroup === undefined ? [] : filterSafeAgentDrafts('investigation-batch', examGroup.agentDrafts)),
    [examGroup],
  )
  const unadoptedCount = countSafeUnadoptedDraftsInGroup(examGroup)

  const [serviceId, setServiceId] = useState('examination-ecg-12-lead')
  const [indication, setIndication] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const previousCaseIdRef = useRef(detail.caseId)
  useEffect(() => {
    if (previousCaseIdRef.current !== detail.caseId) {
      previousCaseIdRef.current = detail.caseId
      setServiceId('examination-ecg-12-lead')
      setIndication('')
      setEditError(null)
    }
  }, [detail.caseId])

  const catalog = useQuery({
    queryKey: ['examination-services', detail.caseId],
    enabled: active,
    queryFn: ({ signal }) => getCaseExaminationServices(detail.caseId, signal),
  })

  const serviceById = useMemo(
    () => new Map((catalog.data?.items ?? []).map(item => [item.service.id, item.service])),
    [catalog.data?.items],
  )

  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const addExaminationToChangeset = async () => {
    if (controller === undefined || readOnly || indication.trim().length < 2) return
    setEditError(null)
    const rowId = buildSafeChangesetRowId('exam', serviceId)
    try {
      await controller.enqueueEdit([
        {
          groupKind: 'investigation-batch',
          investigationKind: 'examination',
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
      ])
      setIndication('')
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const removeExaminationRow = async (rowId: string) => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    const remaining = adoptedItems.filter(item => item.rowId !== rowId)
    try {
      await controller.enqueueEdit([
        remaining.length === 0 && unadoptedCount === 0
          ? { groupKind: 'investigation-batch', investigationKind: 'examination', action: 'discard-group' }
          : {
              groupKind: 'investigation-batch',
              investigationKind: 'examination',
              action: 'patch',
              operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId }],
            },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const discardAllExaminations = async () => {
    if (controller === undefined || readOnly) return
    setEditError(null)
    try {
      await controller.enqueueEdit([
        { groupKind: 'investigation-batch', investigationKind: 'examination', action: 'discard-group' },
      ])
    } catch (error) {
      setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
    }
  }

  const handleApplyOrderSet = (draft: OrderSetDraft) => {
    if (controller === undefined || readOnly) {
      return { addedCount: 0, reviewCount: 0 }
    }
    const edits: EditGroupInput[] = []
    let examAdded = 0
    let labAdded = 0
    let reviewCount = 0

    const examOps = draft.items
      .filter(item => item.candidate?.kind === 'examination')
      .map((item) => {
        const candidate = item.candidate!
        if (candidate.kind !== 'examination') return null
        if (item.disposition === 'needs-review') reviewCount += 1
        examAdded += 1
        const rowId = buildSafeChangesetRowId('exam', candidate.serviceId)
        return {
          kind: 'upsert-row' as const,
          fieldPath: 'investigation.items',
          rowId,
          value: {
            rowId,
            serviceId: candidate.serviceId,
            indication: candidate.indication,
          },
        }
      })
      .filter((op): op is NonNullable<typeof op> => op !== null)

    if (examOps.length > 0) {
      edits.push({
        groupKind: 'investigation-batch',
        investigationKind: 'examination',
        action: 'patch',
        operations: examOps,
      })
    }

    const labOps = draft.items
      .filter(item => item.candidate?.kind === 'laboratory')
      .map((item) => {
        const candidate = item.candidate!
        if (candidate.kind !== 'laboratory') return null
        if (item.disposition === 'needs-review') reviewCount += 1
        labAdded += 1
        const rowId = buildSafeChangesetRowId('lab', candidate.catalogItemId)
        return {
          kind: 'upsert-row' as const,
          fieldPath: 'investigation.items',
          rowId,
          value: {
            rowId,
            catalogItemId: candidate.catalogItemId,
            indicationCode: candidate.indicationCode,
          },
        }
      })
      .filter((op): op is NonNullable<typeof op> => op !== null)

    if (labOps.length > 0) {
      edits.push({
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        action: 'patch',
        operations: labOps,
      })
    }

    if (edits.length > 0) {
      setEditError(null)
      void controller.enqueueEdit(edits).catch((error) => {
        setEditError(error instanceof Error ? getWorkspaceErrorMessage(error, messages) : messages.serviceErrorDescription)
      })
    }

    return {
      addedCount: examAdded,
      ...(labAdded > 0
        ? { extraNote: zh ? `同时向「检验」待签批清单加入 ${labAdded} 项` : `Also added ${labAdded} item(s) to Laboratory` }
        : {}),
      removedCount: 0,
      reviewCount,
    }
  }

  const requests = state?.requests ?? []
  const selected = requests.find(item => item.id === selectedRequestId) ?? requests[0]
  const label = (request: ExaminationRequest) => ({
    issued: zh ? '待收费/执行' : 'Issued',
    accepted: zh ? '已受理' : 'Accepted',
    'in-progress': zh ? '检查中' : 'In progress',
    reported: zh ? '待阅' : 'Unread',
    acknowledged: zh ? '已阅' : 'Acknowledged',
    cancelled: zh ? '已取消' : 'Cancelled',
    'generation-failed': zh ? '未取得结果' : 'No result',
  })[request.status]

  const service = serviceById.get(serviceId)

  const adoptedRows = adoptedItems.map((item) => {
    const svc = serviceById.get(item.serviceId)
    return {
      rowId: item.rowId,
      title: svc?.name ?? item.serviceId,
      subtitle: item.indication,
      extra: (
        <>
          {svc ? <InvestigationPrice locale={locale} presentation="inline" price={svc.outpatientBilling} /> : null}
          <PendingIndicationLine
            catalogItemId={item.serviceId}
            revision={detail.encounter.versionId}
            scope={recommendationScope}
            target={{ caseId: detail.caseId, kind: 'outpatient' }}
          />
        </>
      ),
    }
  })

  const agentAddRows = safeDrafts
    .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
    .flatMap((draft) => {
      const parsed = parseAgentExamItem(draft)
      if (parsed === undefined) return []
      const svc = serviceById.get(parsed.serviceId)
      return [{
        draft,
        rowId: parsed.rowId,
        title: svc?.name ?? parsed.serviceId,
        subtitle: parsed.indication,
        extra: svc ? <InvestigationPrice locale={locale} presentation="inline" price={svc.outpatientBilling} /> : null,
      }]
    })

  return (
    <section className="min-w-0" data-changeset-section="examination" id={elementId} tabIndex={-1}>
      <InvestigationRequestWorkspace
        actionRecords={
          actionContext ? (
            <OutpatientInvestigationActions
              context={actionContext}
              kind="examination"
              locale={locale}
              onSelectRequest={onSelectRequest}
              readOnly={propReadOnly}
              records={requests.map(request => ({
                request,
                title: request.service.name,
                statusLabel: label(request),
              }))}
              selectedRequestId={selected?.id}
            />
          ) : null
        }
        entry={
          readOnly ? null : (
            <FieldGroup>
              <OrderSetSelectorBar
                disabled={readOnly || mutationPending}
                excludeKinds={['medication']}
                itemKinds={['examination']}
                locale={locale}
                onApply={handleApplyOrderSet}
                target={{ caseId: detail.caseId, scope: 'outpatient' }}
              />
              <Field>
                <FieldLabel>{zh ? '功能检查项目' : 'Functional examination'}</FieldLabel>
                <Select
                  disabled={readOnly || mutationPending}
                  onValueChange={(value) => {
                    if (value !== null) setServiceId(value)
                  }}
                  value={serviceId}
                >
                  <SelectTrigger aria-label={zh ? '功能检查项目' : 'Functional examination'}>
                    <SelectValue>{service?.name ?? serviceId}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {catalog.data?.items.map(item => (
                        <SelectItem disabled={!item.available} key={item.service.id} value={item.service.id}>
                          {item.service.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor={`examination-indication-${detail.caseId}`}>
                  {zh ? '检查指征' : 'Clinical indication'}
                </FieldLabel>
                <Textarea
                  disabled={readOnly || mutationPending}
                  id={`examination-indication-${detail.caseId}`}
                  maxLength={500}
                  onChange={event => setIndication(event.target.value)}
                  value={indication}
                />
              </Field>
              {service ? <InvestigationPrice locale={locale} price={service.outpatientBilling} /> : null}
              <Button
                disabled={readOnly || mutationPending || indication.trim().length < 2 || !service}
                onClick={() => { void addExaminationToChangeset() }}
                type="button"
              >
                <PlusIcon aria-hidden="true" data-icon="inline-start" />
                {zh ? '添加功能检查' : 'Add functional examination'}
              </Button>
            </FieldGroup>
          )
        }
        locale={locale}
        onSelectRequest={onSelectRequest}
        pending={
          <div className="flex flex-col gap-3">
            {readOnly ? null : <OutpatientOrderGateGuidance gate={orderGate} locale={locale} />}
            <OutpatientInvestigationDraftList
              adoptedRows={adoptedRows}
              agentAddRows={agentAddRows}
              emptyText={zh ? '暂无待签批功能检查' : 'No pending functional examination'}
              errorMessage={
                editError
                ?? (catalog.isError ? getWorkspaceErrorMessage(catalog.error, messages) : null)
              }
              group={examGroup}
              investigationKind="examination"
              locale={locale}
              onAdoptAll={() => {
                if (examGroup !== undefined) {
                  controller?.adoptMutation.mutate({ scope: 'section', groupId: examGroup.groupId })
                }
              }}
              onAdoptDraft={(draft, confirmStale) => {
                if (examGroup !== undefined) {
                  controller?.adoptMutation.mutate({
                    scope: 'entry',
                    groupId: examGroup.groupId,
                    draftId: draft.draftId,
                    ...(confirmStale ? { confirmStale: true } : {}),
                  })
                }
              }}
              onDiscardAllAdopted={() => { void discardAllExaminations() }}
              onDismissDraft={(draftId) => {
                controller?.dismissMutation.mutate({ mode: 'entries', draftIds: [draftId] })
              }}
              onRemoveAdoptedRow={(rowId) => { void removeExaminationRow(rowId) }}
              onUndoTurn={(turnId) => {
                controller?.dismissMutation.mutate({ mode: 'turn', turnId })
              }}
              pending={mutationPending}
              previewGroup={previewGroup}
              readOnly={readOnly}
              regionLabel={zh ? '待签批功能检查' : 'Pending functional examinations'}
            />
          </div>
        }
        requests={requests.map(request => ({
          id: request.id,
          title: request.service.name,
          statusLabel: label(request),
          unread: request.status === 'reported',
          inProgress: ['issued', 'accepted', 'in-progress'].includes(request.status),
        }))}
        selectedRequestId={selected?.id}
      >
        {selected ? (
          <div className="flex flex-col gap-3">
            <h4>{selected.service.name}</h4>
            <p>
              {selected.indication} · {label(selected)}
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
            {selected.report ? <ExaminationReportText locale={locale} report={selected.report} /> : null}
            {selected.previousReports.length === 0 ? null : (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted-foreground">
                  {zh ? `历史报告 · ${selected.previousReports.length}` : `Earlier reports · ${selected.previousReports.length}`}
                </summary>
                <div className="mt-2 flex flex-col gap-3 border-t pt-2">
                  {selected.previousReports.map(previous => (
                    <ExaminationReportText key={previous.diagnosticReportId} report={previous} locale={locale} />
                  ))}
                </div>
              </details>
            )}
          </div>
        ) : (
          <p>{zh ? '尚未开立功能检查' : 'No functional examination issued'}</p>
        )}
      </InvestigationRequestWorkspace>
    </section>
  )
}
