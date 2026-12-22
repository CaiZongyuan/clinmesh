import { DiagnosisEvidenceLinks, type EvidenceOption } from './diagnosis-evidence.tsx'
import { useDiagnosisReferences } from './outpatient-reference-queries.ts'
import { diagnosisRoleLabel, batchDraftIds, rowFillDrafts, ListRowFieldDrafts, useClinicalEditRevision } from '../clinical-proposal/index.ts'
import {
  diagnosisGroupItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetSignPreviewResult,
  type ClinicianFieldEditOperation,
  type DiagnosisGroupItem,
} from '@clinmesh/contracts/clinical-proposal'
import { OutpatientSuggestionRow } from './outpatient-suggestion-row.tsx'
import { diagnosisVerificationStatusSchema } from '@clinmesh/contracts/his'
import type { ClinicalCatalog, DiagnosisDraftEntry, DiagnosisVerificationStatus, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { CheckCircleIcon, CircleAlertIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  CommittedRowRemoval,
  InlineDraftListRow,
  SectionDraftToolbar,
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  resolveListRowDisplayDrafts,
  findOpenDraftGroup,
  latestTurnIdInGroup,
  type ClinicalChangesetController,
} from '../clinical-proposal/index.ts'
import {
  DiagnosisComposerDialog,
  diagnosisReferenceSnapshot,
  type DiagnosisCatalogSelection,
  type DiagnosisComposerTarget,
  type ReferenceCatalogSearches,
} from './catalog-picker-dialogs.tsx'
import { DiagnosisRoleControl } from './diagnosis-role-control.tsx'
import { diagnosisStatusLabel, diagnosisStatusVariant } from './diagnosis-status-label.ts'
import { DoctorDraftEditorScope, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'
import { useRecordUpdates } from './doctor-record-review-notice.tsx'
import { buildSafeChangesetRowId, useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { OutpatientPackSuggestionsSection } from './pack-panel-parts.tsx'

export interface DiagnosisPageActions {
  confirm: {
    error: Error | null
    onSubmit: () => void
    pending: boolean
  }
  save: {
    error: Error | null
    onSubmit: (entries: DiagnosisDraftEntry[], callbacks?: { onSuccess: () => void; onError: () => void }) => void
    pending: boolean
    savedRevision: string | undefined
    success: boolean
  }
}

interface CachedDiagnosisDisplay {
  readonly code: string
  readonly display: string
  readonly referenceConcept?: DiagnosisDraftEntry['referenceConcept']
}

function primaryFirst(a: Pick<DiagnosisGroupItem, 'role'>, b: Pick<DiagnosisGroupItem, 'role'>) {
  return Number(b.role === 'primary') - Number(a.role === 'primary')
}

function parseAdoptedDiagnosisItems(rawItems: unknown): DiagnosisGroupItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: DiagnosisGroupItem[] = []
  for (const raw of rawItems) {
    const parsed = diagnosisGroupItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items.sort(primaryFirst)
}

function parseAgentDiagnosisDraftItem(draft: ChangesetAgentDraftEntry): DiagnosisGroupItem | undefined {
  if (draft.value === null || typeof draft.value !== 'object' || Array.isArray(draft.value)) return undefined
  const record = draft.value as Record<string, unknown>
  const rowId = typeof record.rowId === 'string' && record.rowId.trim().length > 0
    ? record.rowId.trim()
    : draft.rowId ?? buildSafeChangesetRowId('dx-agent', draft.draftId)
  const parsed = diagnosisGroupItemSchema.safeParse({ ...record, rowId })
  return parsed.success ? parsed.data : undefined
}

export function DiagnosisPage({
  verifyPrimary, onVerificationClose,
  caseId,
  catalog,
  changesetController: propChangesetController,
  elementId,
  evidenceOptions = [],
  locale,
  messages,
  previewResult: propPreviewResult,
  readOnly: propReadOnly,
  recommendationRevision,
  recommendationScope,
  referenceSearch,
  state,
}: {
  caseId: string
  verifyPrimary?: boolean
  onVerificationClose?: () => void
  actions: DiagnosisPageActions
  catalog: ClinicalCatalog['diagnoses']
  changesetController?: ClinicalChangesetController | undefined
  elementId: string
  evidenceOptions?: EvidenceOption[]
  encounter?: { id: string; versionId: string } | undefined
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  readOnly: boolean
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  referenceSearch: ReferenceCatalogSearches['diagnoses']
  state: DoctorCaseDetail['diagnosis']
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const dismissDraftItem = useDoctorDraftItemEdit()
  const changesetContext = useOutpatientChangeset()
  const controller = propChangesetController ?? changesetContext?.controller
  const previewResult = propPreviewResult ?? changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)
  const readOnly = propReadOnly || !clinicalProposalEnabled || controller === undefined

  const dxGroup = findOpenDraftGroup(controller?.changeset, 'diagnosis-set')
  const previewGroup = dxGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === dxGroup.groupId)

  const adoptedItems = useMemo(() => parseAdoptedDiagnosisItems(dxGroup?.payload.items), [dxGroup?.payload.items])
  const safeDrafts = useMemo(
    () => resolveListRowDisplayDrafts(dxGroup),
    [dxGroup],
  )
  const unadoptedCount = countSafeUnadoptedDraftsInGroup(dxGroup)
  const latestTurnId = latestTurnIdInGroup(dxGroup)

  const agentAddRows = useMemo(() => (
    safeDrafts
      .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
      .flatMap((draft) => {
        const parsed = parseAgentDiagnosisDraftItem(draft)
        return parsed === undefined ? [] : [{ draft, item: parsed }]
      })
  ), [safeDrafts])

  const statusSuggestions = adoptedItems.flatMap(item => safeDrafts.flatMap(draft => {
    if (draft.fieldPath !== `diagnosis.items[${item.rowId}].verificationStatus`) return []
    const status = diagnosisVerificationStatusSchema.safeParse(draft.value)
    return status.success ? [{ draft, item, status: status.data }] : []
  }))
  const otherFieldsGroup = dxGroup && statusSuggestions.length > 0
    ? { ...dxGroup, agentDrafts: dxGroup.agentDrafts.filter(entry => !statusSuggestions.some(({ draft }) => draft.draftId === entry.draftId)) }
    : dxGroup
  const expiredRemovals = safeDrafts.filter(draft => draft.kind === 'list-remove' && draft.committedRow)
  const removeDraftByRowId = useMemo(() => {
    const map = new Map<string, ChangesetAgentDraftEntry>()
    for (const draft of safeDrafts) {
      if (draft.kind === 'list-remove' && !draft.committedRow && draft.rowId !== undefined) {
        map.set(draft.rowId, draft)
      }
    }
    return map
  }, [safeDrafts])

  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const confirmedById = useMemo(
    () => new Map((state?.confirmation?.entries.toSorted(primaryFirst) ?? []).map(entry => [entry.catalogItemId, entry])),
    [state?.confirmation?.entries],
  )
  const referenceDisplayCache = useRef<Map<string, CachedDiagnosisDisplay>>(new Map())
  const referenceIds = [...new Set([...adoptedItems, ...agentAddRows.map(row => row.item)].map(item => item.catalogItemId))]
    .filter(id => !catalogById.has(id) && !confirmedById.has(id)).sort()
  const { referenceById } = useDiagnosisReferences(referenceIds)

  const [editError, setEditError] = useState<Error | null>(null)
  const [composerOpen, setComposerOpen] = useState(false)
  const [composerEditRowId, setComposerEditRowId] = useState<string>()
  const [composerRevision, resetComposerRevision] = useClinicalEditRevision(controller, composerOpen && (composerEditRowId ?? 'add'))

  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const resolveDisplay = (catalogItemId: string): { code: string; display: string; referenceConcept?: DiagnosisDraftEntry['referenceConcept'] } => {
    const local = catalogById.get(catalogItemId)
    if (local !== undefined) {
      return {
        code: local.code,
        display: zh ? local.nameZh : local.nameEn,
      }
    }
    const cached = referenceDisplayCache.current.get(catalogItemId)
    if (cached !== undefined) return cached
    const confirmed = confirmedById.get(catalogItemId)
    if (confirmed !== undefined) {
      return {
        code: confirmed.code,
        display: confirmed.display,
        ...(confirmed.referenceConcept === undefined ? {} : { referenceConcept: confirmed.referenceConcept }),
      }
    }
    const fromSearch = referenceById.get(catalogItemId) ?? referenceSearch.data?.items.find(item => item.id === catalogItemId)
    if (fromSearch !== undefined) {
      return {
        code: fromSearch.code,
        display: fromSearch.display,
        referenceConcept: diagnosisReferenceSnapshot(fromSearch),
      }
    }
    return { code: catalogItemId, display: catalogItemId }
  }

  const runGroupEdit = async (operations: readonly ClinicianFieldEditOperation[], discard = false): Promise<boolean> => {
    if (controller === undefined || readOnly) return false
    setEditError(null)
    try {
      await controller.enqueueEdit([
        discard
          ? { groupKind: 'diagnosis-set', action: 'discard-group' }
          : { groupKind: 'diagnosis-set', action: 'patch', operations: [...operations] },
      ], { expectedRev: composerRevision })
      resetComposerRevision()
      return true
    } catch (error) {
      resetComposerRevision()
      setEditError(error instanceof Error ? error : new Error(messages.serviceErrorDescription))
      return false
    }
  }

  const usedCatalogItemIds = useMemo(
    () => new Set(adoptedItems.map(item => item.catalogItemId)),
    [adoptedItems],
  )

  const addEntry = async (selection: DiagnosisCatalogSelection, role: DiagnosisDraftEntry['role'], note: string, verificationStatus: DiagnosisVerificationStatus, evidence: DiagnosisDraftEntry['evidence']): Promise<boolean> => {
    if (readOnly || mutationPending) return false
    if (adoptedItems.length >= 8 || adoptedItems.some(item => item.catalogItemId === selection.catalogItemId)) return false
    referenceDisplayCache.current.set(selection.catalogItemId, {
      code: selection.code,
      display: selection.display,
      ...(selection.referenceConcept === undefined ? {} : { referenceConcept: selection.referenceConcept }),
    })
    const rowId = buildSafeChangesetRowId('dx', selection.catalogItemId)
    const operations: ClinicianFieldEditOperation[] = []
    if (role === 'primary') {
      for (const existing of adoptedItems) {
        if (existing.role === 'primary') {
          operations.push({
            kind: 'upsert-row',
            fieldPath: 'diagnosis.items',
            rowId: existing.rowId,
            value: {
              rowId: existing.rowId,
              catalogItemId: existing.catalogItemId,
              evidence: existing.evidence,
              role: 'secondary',
              verificationStatus: existing.verificationStatus ?? 'provisional',
              ...(existing.note === undefined ? {} : { note: existing.note }),
            },
          })
        }
      }
    }
    const trimmedNote = note.trim()
    operations.push({
      kind: 'upsert-row',
      fieldPath: 'diagnosis.items',
      rowId,
      value: {
        rowId,
        catalogItemId: selection.catalogItemId,
        ...(evidence && { evidence }),
        verificationStatus,
        role,
        ...(trimmedNote.length === 0 ? {} : { note: trimmedNote }),
      },
    })
    return runGroupEdit(operations)
  }

  const applyEntryEdit = async (rowId: string, selection: DiagnosisCatalogSelection, role: DiagnosisDraftEntry['role'], note: string, verificationStatus: DiagnosisVerificationStatus, evidence: DiagnosisDraftEntry['evidence']): Promise<boolean> => {
    if (readOnly || mutationPending) return false
    const target = adoptedItems.find(item => item.rowId === rowId)
    if (target === undefined) return false
    if (adoptedItems.some(item => item.rowId !== rowId && item.catalogItemId === selection.catalogItemId)) return false

    referenceDisplayCache.current.set(selection.catalogItemId, {
      code: selection.code,
      display: selection.display,
      ...(selection.referenceConcept === undefined ? {} : { referenceConcept: selection.referenceConcept }),
    })

    const hasOtherPrimary = adoptedItems.some(item => item.rowId !== rowId && item.role === 'primary')
    const nextRole: DiagnosisDraftEntry['role'] = target.role === 'primary' && role === 'secondary' && !hasOtherPrimary
      ? 'primary'
      : role

    const operations: ClinicianFieldEditOperation[] = []
    if (nextRole === 'primary') {
      for (const existing of adoptedItems) {
        if (existing.rowId !== rowId && existing.role === 'primary') {
          operations.push({
            kind: 'upsert-row',
            fieldPath: 'diagnosis.items',
            rowId: existing.rowId,
            value: {
              rowId: existing.rowId,
              catalogItemId: existing.catalogItemId,
              evidence: existing.evidence,
              role: 'secondary',
              verificationStatus: existing.verificationStatus ?? 'provisional',
              ...(existing.note === undefined ? {} : { note: existing.note }),
            },
          })
        }
      }
    }
    const trimmedNote = note.trim()
    operations.push({
      kind: 'upsert-row',
      fieldPath: 'diagnosis.items',
      rowId,
      value: {
        rowId,
        catalogItemId: selection.catalogItemId,
        ...(evidence && { evidence }),
        verificationStatus,
        role: nextRole,
        ...(trimmedNote.length === 0 ? {} : { note: trimmedNote }),
      },
    })
    return runGroupEdit(operations)
  }

  const removeEntry = (rowId: string) => {
    if (readOnly || mutationPending) return
    const remaining = adoptedItems.filter(item => item.rowId !== rowId)
    if (remaining.length === 0 && unadoptedCount === 0) {
      void runGroupEdit([], true)
      return
    }
    const operations: ClinicianFieldEditOperation[] = [
      { kind: 'delete-row', fieldPath: 'diagnosis.items', rowId },
    ]

    void runGroupEdit(operations)
  }

  const promoteDraftEntryToPrimary = (rowId: string) => {
    if (readOnly || mutationPending) return
    const target = adoptedItems.find(item => item.rowId === rowId)
    if (target === undefined || target.role === 'primary' || target.verificationStatus === 'refuted') return
    const operations: ClinicianFieldEditOperation[] = []
    for (const existing of adoptedItems) {
      if (existing.rowId === rowId || existing.role === 'primary') {
        operations.push({
          kind: 'upsert-row',
          fieldPath: 'diagnosis.items',
          rowId: existing.rowId,
          value: {
            rowId: existing.rowId,
            catalogItemId: existing.catalogItemId,
            ...(existing.evidence === undefined ? {} : { evidence: existing.evidence }),
            role: existing.rowId === rowId ? 'primary' : 'secondary',
            verificationStatus: existing.verificationStatus ?? 'provisional',
            ...(existing.note === undefined ? {} : { note: existing.note }),
          },
        })
      }
    }
    if (operations.length > 0) void runGroupEdit(operations)
  }

  const promoteConfirmedEntryToPrimary = (catalogItemId: string) => {
    if (readOnly || mutationPending || adoptedItems.length > 0 || state?.confirmation === undefined) return
    const target = state.confirmation.entries.find(entry => entry.catalogItemId === catalogItemId)
    if (target === undefined || target.role === 'primary' || target.verificationStatus === 'refuted') return
    const operations: ClinicianFieldEditOperation[] = state.confirmation.entries.map((entry) => {
      referenceDisplayCache.current.set(entry.catalogItemId, {
        code: entry.code,
        display: entry.display,
        ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
      })
      const rowId = buildSafeChangesetRowId('dx', entry.catalogItemId)
      return {
        kind: 'upsert-row',
        fieldPath: 'diagnosis.items',
        rowId,
        value: {
          rowId,
          catalogItemId: entry.catalogItemId,
          role: entry.catalogItemId === catalogItemId ? 'primary' : 'secondary',
          ...(entry.evidence === undefined ? {} : { evidence: entry.evidence }),
          verificationStatus: entry.verificationStatus ?? 'provisional',
          ...(entry.note !== undefined && entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
        },
      }
    })
    if (operations.length > 0) void runGroupEdit(operations)
  }

  const editConfirmedEntries = () => {
    if (readOnly || mutationPending || state?.confirmation === undefined) return
    const entries = adoptedItems.length === 0 ? state.confirmation.entries
      : state.confirmation.entries.filter(entry => entry.role === 'primary' && !usedCatalogItemIds.has(entry.catalogItemId))
    const operations: ClinicianFieldEditOperation[] = entries.map((entry) => {
      referenceDisplayCache.current.set(entry.catalogItemId, {
        code: entry.code,
        display: entry.display,
        ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
      })
      const rowId = buildSafeChangesetRowId('dx', entry.catalogItemId)
      return {
        kind: 'upsert-row',
        fieldPath: 'diagnosis.items',
        rowId,
        value: {
          rowId,
          catalogItemId: entry.catalogItemId,
          role: entry.role,
          evidence: entry.evidence,
          verificationStatus: entry.verificationStatus ?? 'provisional',
          ...(entry.note !== undefined && entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
        },
      }
    })
    if (operations.length > 0) {
      void runGroupEdit(operations).then(saved => {
        const primary = state.confirmation?.entries.find(entry => entry.role === 'primary')
        if (saved && primary) {
          setComposerEditRowId(buildSafeChangesetRowId('dx', primary.catalogItemId))
          setComposerOpen(true)
        }
      })
    }
  }

  const openedVerification = useRef(false)
  useEffect(() => {
    if (!verifyPrimary) { openedVerification.current = false; return }
    if (openedVerification.current || mutationPending || readOnly) return
    openedVerification.current = true
    const primary = adoptedItems.find(item => item.role === 'primary')
    if (primary) {
      setComposerEditRowId(primary.rowId)
      setComposerOpen(true)
    } else {
      editConfirmedEntries()
    }
  })

  const primaryCount = adoptedItems.filter(item => item.role === 'primary').length

  const confirmedEntries = state?.confirmation?.entries.toSorted(primaryFirst) ?? []

  const hasUpdates = useRecordUpdates(caseId, state?.confirmation?.confirmedAt)
  const updateBadge = hasUpdates && !readOnly ? <Badge variant="warning">{zh ? '有新资料' : 'New information'}</Badge> : null
  const adoptionError = dxGroup && controller?.adoptMutation.variables?.groupId === dxGroup.groupId
    ? controller.adoptMutation.error : null
  const primaryIssue = previewGroup?.issues.find(issue => issue.code === 'DIAGNOSIS_PRIMARY_REQUIRED')
  const composerTarget = useMemo<DiagnosisComposerTarget | undefined>(() => {
    if (composerEditRowId === undefined) return undefined
    const target = adoptedItems.find(item => item.rowId === composerEditRowId)
    if (target === undefined) return undefined
    const info = resolveDisplay(target.catalogItemId)
    return {
      key: target.rowId,
      catalogItemId: target.catalogItemId,
      code: info.code,
      display: info.display,
      note: target.note ?? '',
      ...(info.referenceConcept === undefined ? {} : { referenceConcept: info.referenceConcept }),
      role: target.role,
      evidence: target.evidence,
      verificationStatus: target.verificationStatus,
    }
  }, [adoptedItems, composerEditRowId, catalogById, confirmedById, locale, referenceById, referenceSearch.data])

  const composerDefaultRole: DiagnosisDraftEntry['role'] = adoptedItems.some(item => item.role === 'primary')
    ? 'secondary'
    : 'primary'

  if (readOnly && state?.confirmation === undefined) {
    return (
      <section aria-labelledby="diagnosis-heading" className="flex flex-col gap-3" data-changeset-section="diagnosis" id={elementId} tabIndex={-1}>
        <h3 className="text-sm font-semibold" id="diagnosis-heading">{messages.diagnosisRecord}</h3>
      </section>
    )
  }

  const draftEntrySection = (
    <section aria-label={zh ? '填写诊断' : 'Enter diagnosis'} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold" id="diagnosis-heading">{messages.diagnosis}
          <Badge variant="outline">{zh ? '草稿' : 'Draft'}</Badge>
        </h3>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            aria-label={messages.addDiagnosis}
            data-agent-catalog-trigger="diagnosis"
            disabled={mutationPending || adoptedItems.length >= 8}
            onClick={() => {
              setComposerEditRowId(undefined)
              setComposerOpen(true)
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            <PlusIcon data-icon="inline-start" />
            {zh ? '添加' : 'Add'}
          </Button>
          {adoptedItems.length > 0 ? (
            <Button data-agent-responsibility=""
              disabled={mutationPending}
              onClick={() => { void runGroupEdit([], true) }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon aria-hidden="true" /><span className="sr-only">{zh ? '清空待签批诊断' : 'Clear pending diagnoses'}</span>
            </Button>
          ) : null}
        </div>
        <p className="sr-only">
          {zh ? `最多 8 条 · 待签批 ${adoptedItems.length} 条` : `Up to 8 · ${adoptedItems.length} pending`}
        </p>
      </div>

      {!readOnly && adoptedItems.length > 0 && primaryCount !== 1 ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{primaryIssue?.message ?? messages.diagnosisPrimaryRequiredDescription}</AlertTitle>
        </Alert>
      ) : null}

      <DoctorDraftEditorScope id={composerEditRowId === undefined ? undefined : adoptedItems.find(item => item.rowId === composerEditRowId)?.catalogItemId} open={composerOpen}>
        {commit => (
          <DiagnosisComposerDialog
            errorMessage={editError === null ? null : getWorkspaceErrorMessage(editError, messages)}
            atCapacity={adoptedItems.length >= 8}
            defaultRole={composerDefaultRole}
            disabled={mutationPending}
            excludedIds={composerEditRowId === undefined
              ? usedCatalogItemIds
              : new Set(adoptedItems.filter(item => item.rowId !== composerEditRowId).map(item => item.catalogItemId))}
            localCatalog={catalog}
            locale={locale}
            evidenceOptions={evidenceOptions}
            onConfirm={async (selection, role, note, verificationStatus, evidence) => {
              const previous = composerEditRowId === undefined
                ? undefined
                : adoptedItems.find(item => item.rowId === composerEditRowId)
              const accepted = composerEditRowId === undefined
                ? await addEntry(selection, role, note, verificationStatus, evidence)
                : await applyEntryEdit(composerEditRowId, selection, role, note, verificationStatus, evidence)
              if (!accepted) return false
              commit()
              if (previous?.catalogItemId !== selection.catalogItemId) dismissDraftItem(selection.catalogItemId)
              return true
            }}
            onOpenChange={open => {
              setComposerOpen(open)
              if (!open && verifyPrimary) onVerificationClose?.()
            }}
            open={composerOpen}
            pendingItems={
              <section aria-label={zh ? '本次待签批诊断' : 'Pending diagnoses'} className="flex flex-col gap-2 border-b p-4">
                <p className="text-sm font-medium">
                  {zh ? `待签批 ${adoptedItems.length} 项 · 最多 8 项` : `${adoptedItems.length} pending · Up to 8`}
                </p>
                {adoptedItems.map((entry) => {
                  const info = resolveDisplay(entry.catalogItemId)
                  return (
                    <div className="flex min-w-0 items-start justify-between gap-2 text-sm" key={entry.rowId}>
                      <div className="min-w-0">
                        <Button data-agent-responsibility=""
                          aria-label={`${zh ? '编辑待签批诊断' : 'Edit pending diagnosis'} ${info.display}`}
                          className="h-auto whitespace-normal text-left"
                          disabled={mutationPending}
                          onClick={() => setComposerEditRowId(entry.rowId)}
                          type="button"
                          variant="ghost"
                        >
                          {info.display} · {diagnosisRoleLabel(entry, zh)} · {diagnosisStatusLabel(locale, entry.verificationStatus)}
                        </Button>
                        {entry.note ? <p className="break-words text-xs text-muted-foreground">{entry.note}</p> : null}
                      </div>
                      <Button data-agent-responsibility=""
                        aria-label={`${zh ? '移除待签批诊断' : 'Remove pending diagnosis'} ${info.display}`}
                        disabled={mutationPending}
                        onClick={() => {
                          removeEntry(entry.rowId)
                          if (composerEditRowId === entry.rowId) setComposerEditRowId(undefined)
                        }}
                        type="button"
                        variant="ghost"
                      >
                        {zh ? '移除' : 'Remove'}
                      </Button>
                    </div>
                  )
                })}
              </section>
            }
            search={referenceSearch}
            target={composerTarget}
          />
        )}
      </DoctorDraftEditorScope>
    </section>
  )

  const draftIds = batchDraftIds([
    ...statusSuggestions.map(({ draft }) => draft),
    ...agentAddRows.map(({ draft }) => draft),
    ...adoptedItems.flatMap(({ rowId }) => {
      const removal = removeDraftByRowId.get(rowId)
      const fills = rowFillDrafts(otherFieldsGroup, rowId)
      return removal ? [removal, ...fills] : fills
    }),
  ])
  const pendingSection = (
    <section aria-label={zh ? '待签批诊断清单' : 'Pending diagnosis changes'} className="flex min-w-0 flex-col gap-2.5">
      {!readOnly && unadoptedCount > 0 && dxGroup !== undefined ? (
        <SectionDraftToolbar
          disabled={readOnly}
          hasNonStaleDrafts={draftIds.length > 0}
          latestTurnId={latestTurnId}
          locale={locale}
          onAdoptAll={() => {
            controller?.adoptMutation.mutate({ scope: 'section', groupId: dxGroup.groupId, draftIds })
          }}
          onUndoTurn={(turnId) => {
            controller?.dismissMutation.mutate({ mode: 'turn', turnId })
          }}
          pending={mutationPending}
          unadoptedCount={unadoptedCount}
        />
      ) : null}

      {expiredRemovals.length === 0 && adoptedItems.length === 0 && agentAddRows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {zh ? '暂无待签批诊断' : 'No pending diagnosis changes'}
        </p>
      ) : (
        <div className="flex flex-col overflow-x-auto rounded-lg border [&>*]:min-w-[36rem] [&>[data-changeset-row-mode]]:rounded-none [&>[data-changeset-row-mode]]:border-0 [&>[data-changeset-row-mode]+*]:border-t">
          <div className="grid grid-cols-[1.75rem_4.75rem_1.25fr_5.5rem_1fr_5.25rem] gap-2 border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
            <span>#</span><span>{messages.diagnosisRole}</span><span>{messages.diagnosis}</span><span>{zh ? '诊断状态' : 'Diagnosis status'}</span><span>{zh ? '依据' : 'Evidence'}</span>
          </div>
          {expiredRemovals.map(draft => (
            <CommittedRowRemoval
              key={draft.draftId} draft={draft} locale={locale} disabled={readOnly}
              pending={mutationPending} onDismiss={draftId => dxGroup && controller?.dismissDraft(dxGroup.groupId, draftId)}
            />
          ))}
          {adoptedItems.map((entry, rowIndex) => {
            const info = resolveDisplay(entry.catalogItemId)
            const removeDraft = removeDraftByRowId.get(entry.rowId)
            const issues = extractRowIssues({
              rowId: entry.rowId,
              draft: removeDraft,
              previewGroup,
            })
            return (
              <InlineDraftListRow
                actions={
                  !readOnly && removeDraft === undefined ? (
                    <div className="flex items-center gap-1">
                      <Button
                        data-diagnosis-edit=""
                        data-primary-verification={entry.role === 'primary' ? '' : undefined}
                        aria-label={`${zh ? '编辑' : 'Edit'} ${info.display}`}
                        disabled={mutationPending}
                        onClick={() => {
                          setComposerEditRowId(entry.rowId)
                          setComposerOpen(true)
                        }}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        {entry.role === 'primary' ? (zh ? '核实' : 'Verify') : (zh ? '编辑' : 'Edit')}
                      </Button>
                      <Button
                        agentResponsibility
                        aria-label={`${zh ? '移除' : 'Remove'} ${info.display}`}
                        disabled={mutationPending}
                        onClick={() => removeEntry(entry.rowId)}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <Trash2Icon aria-hidden="true" />
                      </Button>
                    </div>
                  ) : null
                }
                disabled={readOnly}
                fieldPath={`diagnosis.items[${entry.rowId}]`}
                issues={issues}
                key={entry.rowId}
                locale={locale}
                draft={removeDraft}
                mode={removeDraft === undefined ? 'adopted' : 'agent-remove'}
                onAdopt={
                  removeDraft === undefined || dxGroup === undefined
                    ? undefined
                    : confirmStale => controller?.adoptMutation.mutate({
                        scope: 'entry',
                        groupId: dxGroup.groupId,
                        draftId: removeDraft.draftId,
                        ...(confirmStale ? { confirmStale: true } : {}),
                      })
                }
                onDismiss={
                  removeDraft === undefined
                    ? undefined
                    : () => dxGroup && controller?.dismissDraft(dxGroup.groupId, removeDraft.draftId)
                }
                pending={mutationPending}
                stale={removeDraft?.stale ?? false}
              >
                <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                  <div className="grid min-w-0 grid-cols-[1.75rem_4.75rem_1.25fr_5.5rem_1fr] items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">{rowIndex + 1}</span>
                    <DiagnosisRoleControl
                      canPromote={!readOnly && removeDraft === undefined && entry.role === 'secondary' && entry.verificationStatus !== 'refuted'}
                      disabled={mutationPending}
                      display={info.display}
                      locale={locale}
                      onPromote={() => promoteDraftEntryToPrimary(entry.rowId)}
                      primaryLabel={messages.primaryDiagnosis}
                      role={entry.role}
                      secondaryLabel={messages.secondaryDiagnosis}
                    />
                    <div className="min-w-0 break-words">
                      <span className={entry.verificationStatus === 'refuted' ? 'text-muted-foreground line-through' : 'font-medium'}>{info.display}</span>
                      {entry.role === 'primary' && updateBadge}
                      <span className="ml-1 font-mono text-xs text-muted-foreground">{info.code}</span>
                    </div>
                    <Badge className="justify-self-start" variant={diagnosisStatusVariant(entry.verificationStatus)}>
                      {diagnosisStatusLabel(locale, entry.verificationStatus)}
                    </Badge>
                    <DiagnosisEvidenceLinks evidence={entry.evidence} options={evidenceOptions} locale={locale} />
                  </div>
                  {entry.note ? <p className="text-xs text-muted-foreground break-words">{entry.note}</p> : null}
                  <ListRowFieldDrafts group={otherFieldsGroup} rowId={entry.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={previewGroup} />
                </div>
              </InlineDraftListRow>
            )
          })}

          {[...statusSuggestions, ...agentAddRows.map(row => ({ ...row, status: undefined }))].map(suggestion => {
            const { draft, item } = suggestion
            const info = resolveDisplay(item.catalogItemId)
            const status = suggestion.status
            return (
              <OutpatientSuggestionRow
                draft={draft}
                action={status ? (zh ? '采纳' : 'Adopt') : (zh ? '加入' : 'Add')}
                issues={extractRowIssues({ rowId: item.rowId, draft, previewGroup })}
                disabled={readOnly}
                key={draft.draftId}
                locale={locale}
                onAdopt={confirmStale => dxGroup && controller?.adoptMutation.mutate({
                  scope: 'entry', groupId: dxGroup.groupId, draftId: draft.draftId,
                  ...(confirmStale ? { confirmStale: true } : {}),
                })}
                onDismiss={() => dxGroup && controller?.dismissDraft(dxGroup.groupId, draft.draftId)}
                pending={mutationPending}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{info.display}</span>
                  <span className="font-mono text-xs text-muted-foreground">{info.code}</span>
                  {status ? <span>{zh ? '改为' : 'Change to'} {diagnosisStatusLabel(locale, status)}</span> : (
                    <span>{diagnosisRoleLabel(item, zh)} · {diagnosisStatusLabel(locale, item.verificationStatus)}</span>
                  )}
                </div>
                {!status && item.note ? <p className="text-xs text-muted-foreground">{item.note}</p> : null}
              </OutpatientSuggestionRow>
            )
          })}
        </div>
      )}
      <OutpatientPackSuggestionsSection
        caseId={caseId}
        disabled={readOnly || mutationPending}
        enabled={!propReadOnly}
        kind="diagnosis"
        locale={locale}
        revision={recommendationRevision}
        scope={recommendationScope}
      />
    </section>
  )

  return (
    <section
      aria-label={messages.diagnosisRecord}
      className="flex flex-col gap-4"
      data-changeset-section="diagnosis"
      id={elementId}
      tabIndex={-1}
    >
      {adoptionError ? <Alert variant="destructive"><AlertDescription>{adoptionError.message}</AlertDescription></Alert> : null}
      {editError === null || composerOpen ? null : (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{getWorkspaceErrorTitle(editError, messages, messages.operationFailed)}</AlertTitle>
          <AlertDescription>{getWorkspaceErrorMessage(editError, messages)}</AlertDescription>
        </Alert>
      )}

      <DoctorOrderWorkspace
        details={null}
        entry={readOnly ? null : draftEntrySection}
        hasRecords={state?.confirmation !== undefined}
        pending={pendingSection}
        records={state?.confirmation === undefined ? null : (
          <section
            aria-label={zh ? '诊断列表' : 'Diagnosis list'}
            className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
                  <CheckCircleIcon aria-hidden="true" className="size-4 shrink-0 text-success" />
                  <span className="min-w-0">
                    {messages.diagnosisConfirmed} · {zh
                      ? `第 ${state.confirmation.revisionNumber} 次签署`
                      : `Revision ${state.confirmation.revisionNumber}`}
                  </span>
                </p>
              </div>
            </div>
            {confirmedEntries.length === 0 ? null : (
              <div className="min-w-0 overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">#</TableHead>
                      <TableHead className="w-28">{messages.diagnosisCode}</TableHead>
                      <TableHead>{messages.diagnosisDisplay}</TableHead>
                      <TableHead className="w-28">{messages.diagnosisRole}</TableHead>
                      <TableHead className="w-28">{zh ? '诊断状态' : 'Diagnosis status'}</TableHead>
                      <TableHead>{zh ? '依据' : 'Evidence'}</TableHead>
                      <TableHead>{messages.diagnosisNote}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {confirmedEntries.map((entry, index) => (
                      <TableRow key={`${entry.catalogItemId}-${index}`}>
                        <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">{index + 1}</TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">{entry.code}</TableCell>
                        <TableCell className="whitespace-normal break-words font-medium">
                          <span className={entry.verificationStatus === 'refuted' ? 'text-muted-foreground line-through' : undefined} data-agent-diagnosis-entry="">
                            {entry.display}
                          </span>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <DiagnosisRoleControl
                              canPromote={!readOnly && adoptedItems.length === 0 && entry.role === 'secondary' && entry.verificationStatus !== 'refuted'}
                              disabled={mutationPending}
                              display={entry.display}
                              locale={locale}
                              onPromote={() => promoteConfirmedEntryToPrimary(entry.catalogItemId)}
                              primaryLabel={messages.primaryDiagnosis}
                              role={entry.role}
                              secondaryLabel={messages.secondaryDiagnosis}
                            />
                            {entry.role === 'primary' && primaryCount === 0 && !usedCatalogItemIds.has(entry.catalogItemId) && !readOnly && <>
                              {updateBadge}
                              <Button data-agent-responsibility="" data-primary-verification="" size="xs" variant="outline"
                                aria-label={`${zh ? '核实主诊断' : 'Verify primary'} · ${entry.display}`}
                                disabled={mutationPending || adoptedItems.length >= 8}
                                onClick={() => editConfirmedEntries()} type="button">
                                {zh ? '核实' : 'Verify'}
                              </Button>
                            </>}
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={diagnosisStatusVariant(entry.verificationStatus)}>
                            {diagnosisStatusLabel(locale, entry.verificationStatus)}
                          </Badge>
                        </TableCell>
                        <TableCell className="whitespace-normal"><DiagnosisEvidenceLinks evidence={entry.evidence} options={evidenceOptions} locale={locale} /></TableCell>
                        <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                          {entry.note || (zh ? '未填写备注' : 'No note recorded')}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </section>
        )}
      />
    </section>
  )
}
