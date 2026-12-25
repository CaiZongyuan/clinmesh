import { DiagnosisEvidenceLinks, evidenceKey, type EvidenceOption } from './diagnosis-evidence.tsx'
import { useDiagnosisReferences } from './outpatient-reference-queries.ts'
import { diagnosisRoleLabel, batchDraftIds, rowFillDrafts, ListRowFieldDrafts } from '../clinical-proposal/index.ts'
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
import { Input } from '@clinmesh/ui/components/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { CheckCircleIcon, CheckIcon, CircleAlertIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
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
  diagnosisReferenceSnapshot,
  type DiagnosisCatalogSelection,
  type ReferenceCatalogSearches,
} from './catalog-picker-dialogs.tsx'
import { DiagnosisHistory } from './diagnosis-history.tsx'
import { DiagnosisRoleControl } from './diagnosis-role-control.tsx'
import { diagnosisStatusLabel, diagnosisStatusVariant, diagnosisVerificationOptions } from './diagnosis-status-label.ts'
import { useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'
import { useRecordUpdates } from './doctor-record-review-notice.tsx'
import {
  InlineCatalogAddRow,
  InlineCellPillPopover,
  InlineOrderGridFrame,
  InlineOrderGridQuickStrip,
  type InlineCatalogOption,
  type InlinePillTone,
} from './inline-order-grid.tsx'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'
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

function statusPillTone(status: DiagnosisVerificationStatus | undefined): InlinePillTone {
  switch (status ?? 'provisional') {
    case 'confirmed':
      return 'success'
    case 'unconfirmed':
      return 'warning'
    case 'refuted':
      return 'secondary'
    case 'provisional':
    default:
      return 'info'
  }
}

function InlineDiagnosisNoteCell({
  changesetRev = 0,
  disabled,
  display,
  initialNote,
  locale,
  onCommit,
}: {
  changesetRev?: number | undefined
  disabled: boolean
  display: string
  initialNote: string
  locale: WorkspaceLocale
  onCommit: (
    nextNote: string,
    options: { readonly expectedRev: number; readonly confirmRetry: boolean },
  ) => Promise<{ readonly ok: boolean; readonly conflict?: boolean }>
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [draft, setDraft] = useState(initialNote)
  const [saveError, setSaveError] = useState<'error' | 'conflict' | null>(null)
  const [saving, setSaving] = useState(false)
  const dirtyBaseRevRef = useRef<number | null>(null)

  useEffect(() => {
    if (dirtyBaseRevRef.current === null) {
      setDraft(initialNote)
      setSaveError(null)
    }
  }, [initialNote])

  const commitIfChanged = async (confirmRetry: boolean) => {
    if (!confirmRetry && saveError !== null) return
    const trimmed = draft.trim()
    if (!confirmRetry && trimmed === initialNote.trim()) {
      dirtyBaseRevRef.current = null
      setSaveError(null)
      return
    }
    const expectedRev = confirmRetry
      ? changesetRev
      : (dirtyBaseRevRef.current ?? changesetRev)
    setSaving(true)
    setSaveError(null)
    const result = await onCommit(trimmed, { expectedRev, confirmRetry })
    setSaving(false)
    if (result.ok) {
      dirtyBaseRevRef.current = null
      setSaveError(null)
    } else {
      setSaveError(result.conflict ? 'conflict' : 'error')
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <Input
        aria-invalid={saveError !== null || undefined}
        aria-label={`${zh ? '诊断备注' : 'Diagnosis note'} ${display}`}
        className={cn(
          'h-7 w-full min-w-0 border-transparent bg-transparent px-1.5 text-xs placeholder:text-muted-foreground/55 dark:placeholder:text-muted-foreground/45 shadow-none hover:border-border hover:bg-card focus-visible:border-ring focus-visible:bg-card dark:bg-transparent dark:hover:bg-card dark:focus-visible:bg-card',
          dirtyBaseRevRef.current !== null && 'border-warning/50 bg-card dark:bg-card',
          saveError !== null && 'border-destructive/60 bg-card dark:bg-card',
        )}
        disabled={disabled || saving}
        maxLength={500}
        onBlur={() => { void commitIfChanged(false) }}
        onChange={(event) => {
          if (dirtyBaseRevRef.current === null) {
            dirtyBaseRevRef.current = changesetRev
          }
          setDraft(event.currentTarget.value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void commitIfChanged(saveError !== null)
          } else if (event.key === 'Escape') {
            setDraft(initialNote)
            dirtyBaseRevRef.current = null
            setSaveError(null)
            event.currentTarget.blur()
          }
        }}
        placeholder={zh ? '填写备注…' : 'Add note…'}
        value={draft}
      />
      {saveError !== null ? (
        <div
          className="flex flex-wrap items-center gap-1.5 text-[11px] text-destructive"
          role={saveError === 'conflict' ? 'alert' : undefined}
        >
          <span>
            {saveError === 'conflict'
              ? (zh ? '草稿已被其他更新修改，请核对后重试保存' : 'Draft updated elsewhere; review and retry save')
              : (zh ? '备注未保存' : 'Note not saved')}
          </span>
          <Button
            agentResponsibility
            className="h-5 px-1.5 text-[11px]"
            disabled={disabled || saving}
            onClick={() => { void commitIfChanged(true) }}
            size="xs"
            type="button"
            variant="outline"
          >
            {saveError === 'conflict'
              ? (zh ? '核对后重试保存' : 'Review & retry save')
              : (zh ? '重试保存' : 'Retry save')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export function DiagnosisPage({
  verifyPrimary,
  onVerificationClose,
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
  const safeDrafts = useMemo(() => resolveListRowDisplayDrafts(dxGroup), [dxGroup])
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
  const { referenceById, isPending: referenceLookupPending } = useDiagnosisReferences(referenceIds)

  const [editError, setEditError] = useState<Error | null>(null)
  const [searchInput, setSearchInput] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [lastSearchedQuery, setLastSearchedQuery] = useState<string | null>(null)
  const [openStatusRowId, setOpenStatusRowId] = useState<string | null>(null)
  const [openEvidenceRowId, setOpenEvidenceRowId] = useState<string | null>(null)
  const primaryStatusTriggerRef = useRef<HTMLButtonElement>(null)

  const mutationPending = controller !== undefined && (
    controller.editMutation.isPending
    || controller.adoptMutation.isPending
    || controller.dismissMutation.isPending
  )

  const searchOnSearchRef = useRef(referenceSearch.onSearch)
  searchOnSearchRef.current = referenceSearch.onSearch

  // Trigger remote catalog search on open and debounced query changes (skip single-char noise).
  useEffect(() => {
    if (!searchOpen || readOnly) return
    const trimmed = searchInput.trim()
    if (trimmed.length === 1) return
    if (lastSearchedQuery === trimmed) return
    const delay = lastSearchedQuery === null ? 0 : 250
    const timer = window.setTimeout(() => {
      setLastSearchedQuery(trimmed)
      searchOnSearchRef.current(trimmed, 1)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [lastSearchedQuery, readOnly, searchInput, searchOpen])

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
    if (referenceLookupPending && referenceIds.includes(catalogItemId)) {
      return {
        code: '',
        display: zh ? '正在加载诊断名称…' : 'Loading diagnosis…',
      }
    }
    return { code: catalogItemId, display: catalogItemId }
  }

  const runGroupEditDetailed = useCallback(async (
    operations: readonly ClinicianFieldEditOperation[],
    discard = false,
    expectedRev?: number,
  ): Promise<{ readonly ok: boolean; readonly conflict?: boolean }> => {
    if (controller === undefined || readOnly) return { ok: false }
    setEditError(null)
    try {
      await controller.enqueueEdit([
        discard
          ? { groupKind: 'diagnosis-set', action: 'discard-group' }
          : { groupKind: 'diagnosis-set', action: 'patch', operations: [...operations] },
      ], expectedRev === undefined ? undefined : { expectedRev })
      return { ok: true }
    } catch (error) {
      setEditError(error instanceof Error ? error : new Error(messages.serviceErrorDescription))
      return { ok: false, conflict: error instanceof ApiClientError && error.status === 409 }
    }
  }, [controller, messages.serviceErrorDescription, readOnly])

  const runGroupEdit = useCallback(async (
    operations: readonly ClinicianFieldEditOperation[],
    discard = false,
    expectedRev?: number,
  ): Promise<boolean> => {
    const result = await runGroupEditDetailed(operations, discard, expectedRev)
    return result.ok
  }, [runGroupEditDetailed])

  const usedCatalogItemIds = useMemo(
    () => new Set(adoptedItems.map(item => item.catalogItemId)),
    [adoptedItems],
  )

  const upsertDiagnosisRow = (
    rowId: string,
    entry: {
      readonly catalogItemId: string
      readonly evidence?: DiagnosisDraftEntry['evidence'] | undefined
      readonly note?: string | undefined
      readonly role: DiagnosisDraftEntry['role']
      readonly verificationStatus?: DiagnosisVerificationStatus | undefined
    },
  ): ClinicianFieldEditOperation => {
    const trimmedNote = entry.note?.trim()
    return {
      kind: 'upsert-row',
      fieldPath: 'diagnosis.items',
      rowId,
      value: {
        rowId,
        catalogItemId: entry.catalogItemId,
        ...(entry.evidence === undefined || entry.evidence.length === 0 ? {} : { evidence: entry.evidence }),
        role: entry.role,
        verificationStatus: entry.verificationStatus ?? 'provisional',
        ...(trimmedNote === undefined || trimmedNote.length === 0 ? {} : { note: trimmedNote }),
      },
    }
  }

  const demoteOtherPrimaries = (excludeRowId?: string): ClinicianFieldEditOperation[] =>
    adoptedItems
      .filter(existing => existing.role === 'primary' && existing.rowId !== excludeRowId)
      .map(existing => upsertDiagnosisRow(existing.rowId, { ...existing, role: 'secondary' }))

  const buildConfirmedUpsertOperations = (
    entries: NonNullable<DoctorCaseDetail['diagnosis']>['confirmation'] extends { entries: infer E } | undefined ? E : never,
    promoteCatalogItemId?: string,
  ): ClinicianFieldEditOperation[] =>
    entries.map((entry) => {
      referenceDisplayCache.current.set(entry.catalogItemId, {
        code: entry.code,
        display: entry.display,
        ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
      })
      const rowId = buildSafeChangesetRowId('dx', entry.catalogItemId)
      const role: DiagnosisDraftEntry['role'] = promoteCatalogItemId === undefined
        ? entry.role
        : entry.catalogItemId === promoteCatalogItemId ? 'primary' : 'secondary'
      return upsertDiagnosisRow(rowId, { ...entry, role })
    })

  const addEntry = async (
    selection: DiagnosisCatalogSelection,
    overrides?: {
      role?: DiagnosisDraftEntry['role']
      verificationStatus?: DiagnosisVerificationStatus
      note?: string
      evidence?: DiagnosisDraftEntry['evidence']
    },
  ): Promise<boolean> => {
    if (readOnly || mutationPending) return false
    if (adoptedItems.length >= 8 || adoptedItems.some(item => item.catalogItemId === selection.catalogItemId)) return false
    referenceDisplayCache.current.set(selection.catalogItemId, {
      code: selection.code,
      display: selection.display,
      ...(selection.referenceConcept === undefined ? {} : { referenceConcept: selection.referenceConcept }),
    })
    const role: DiagnosisDraftEntry['role'] = overrides?.role ?? (adoptedItems.some(item => item.role === 'primary') ? 'secondary' : 'primary')
    const rowId = buildSafeChangesetRowId('dx', selection.catalogItemId)
    const operations: ClinicianFieldEditOperation[] = [
      ...(role === 'primary' ? demoteOtherPrimaries() : []),
      upsertDiagnosisRow(rowId, {
        catalogItemId: selection.catalogItemId,
        evidence: overrides?.evidence,
        note: overrides?.note,
        role,
        verificationStatus: overrides?.verificationStatus ?? 'provisional',
      }),
    ]
    const saved = await runGroupEdit(operations)
    if (saved) dismissDraftItem(selection.catalogItemId)
    return saved
  }

  const updateRowDetailed = async (
    rowId: string,
    patch: Partial<Pick<DiagnosisGroupItem, 'role' | 'verificationStatus' | 'note' | 'evidence'>>,
    expectedRev?: number,
  ): Promise<{ readonly ok: boolean; readonly conflict?: boolean }> => {
    if (readOnly || mutationPending) return { ok: false }
    const target = adoptedItems.find(item => item.rowId === rowId)
    if (target === undefined) return { ok: false }
    const nextRole = patch.role ?? target.role
    const nextStatus = patch.verificationStatus ?? target.verificationStatus ?? 'provisional'
    if (nextRole === 'primary' && nextStatus === 'refuted') return { ok: false }
    const operations: ClinicianFieldEditOperation[] = [
      ...(nextRole === 'primary' ? demoteOtherPrimaries(rowId) : []),
      upsertDiagnosisRow(rowId, {
        catalogItemId: target.catalogItemId,
        role: nextRole,
        verificationStatus: nextStatus,
        note: patch.note !== undefined ? patch.note : target.note,
        evidence: patch.evidence !== undefined ? patch.evidence : target.evidence,
      }),
    ]
    return runGroupEditDetailed(operations, false, expectedRev)
  }

  const updateRow = async (
    rowId: string,
    patch: Partial<Pick<DiagnosisGroupItem, 'role' | 'verificationStatus' | 'note' | 'evidence'>>,
  ): Promise<boolean> => {
    const result = await updateRowDetailed(rowId, patch, controller?.changeset?.rev)
    return result.ok
  }

  const removeEntry = (rowId: string) => {
    if (readOnly || mutationPending) return
    const remaining = adoptedItems.filter(item => item.rowId !== rowId)
    if (remaining.length === 0 && unadoptedCount === 0) {
      void runGroupEdit([], true)
      return
    }
    void runGroupEdit([{ kind: 'delete-row', fieldPath: 'diagnosis.items', rowId }])
  }

  const promoteDraftEntryToPrimary = (rowId: string) => {
    const target = adoptedItems.find(item => item.rowId === rowId)
    if (target === undefined || target.role === 'primary' || target.verificationStatus === 'refuted') return
    void updateRow(rowId, { role: 'primary' })
  }

  const promoteConfirmedEntryToPrimary = (catalogItemId: string) => {
    if (readOnly || mutationPending || adoptedItems.length > 0 || state?.confirmation === undefined) return
    const target = state.confirmation.entries.find(entry => entry.catalogItemId === catalogItemId)
    if (target === undefined || target.role === 'primary' || target.verificationStatus === 'refuted') return
    const operations = buildConfirmedUpsertOperations(state.confirmation.entries, catalogItemId)
    if (operations.length > 0) void runGroupEdit(operations)
  }

  const editConfirmedEntries = () => {
    if (readOnly || mutationPending || state?.confirmation === undefined) return
    const entries = adoptedItems.length === 0
      ? state.confirmation.entries
      : state.confirmation.entries.filter(entry => entry.role === 'primary' && !usedCatalogItemIds.has(entry.catalogItemId))
    const operations = buildConfirmedUpsertOperations(entries)
    if (operations.length > 0) {
      void runGroupEdit(operations).then((saved) => {
        const primary = state.confirmation?.entries.find(entry => entry.role === 'primary')
        if (saved && primary) {
          const nextRowId = buildSafeChangesetRowId('dx', primary.catalogItemId)
          setOpenStatusRowId(nextRowId)
          requestAnimationFrame(() => primaryStatusTriggerRef.current?.focus())
        }
      })
    }
  }

  const openedVerification = useRef(false)
  useEffect(() => {
    if (!verifyPrimary) {
      openedVerification.current = false
      return
    }
    if (openedVerification.current || mutationPending || readOnly) return
    openedVerification.current = true
    const primary = adoptedItems.find(item => item.role === 'primary')
    if (primary) {
      setOpenStatusRowId(primary.rowId)
      requestAnimationFrame(() => primaryStatusTriggerRef.current?.focus())
    } else {
      editConfirmedEntries()
    }
  })

  const primaryCount = adoptedItems.filter(item => item.role === 'primary').length
  const confirmedEntries = state?.confirmation?.entries.toSorted(primaryFirst) ?? []
  const hasPrimaryVerificationAction = !readOnly
    && primaryCount === 0
    && confirmedEntries.some(entry => entry.role === 'primary' && !usedCatalogItemIds.has(entry.catalogItemId))

  const hasUpdates = useRecordUpdates(caseId, state?.confirmation?.confirmedAt)
  const updateBadge = hasUpdates && !readOnly ? <Badge variant="warning">{zh ? '有新资料' : 'New information'}</Badge> : null
  const adoptionError = dxGroup && controller?.adoptMutation.variables?.groupId === dxGroup.groupId
    ? controller.adoptMutation.error
    : null
  const primaryIssue = previewGroup?.issues.find(issue => issue.code === 'DIAGNOSIS_PRIMARY_REQUIRED')

  // Build inline autocomplete catalog options (remote ICD-10 with local common fallback + pinyin matching).
  const remoteItems = referenceSearch.data?.items ?? []
  const useLocalCatalog = referenceSearch.isError
    || (searchInput.trim().length === 0 && referenceSearch.data !== undefined && remoteItems.length === 0)
    || referenceSearch.data === undefined

  const catalogOptions = useMemo<InlineCatalogOption<DiagnosisCatalogSelection>[]>(() => {
    const query = searchInput.trim()
    if (useLocalCatalog) {
      return catalog
        .filter((item) => {
          const display = zh ? item.nameZh : item.nameEn
          return matchesInlineCatalogQuery(query, [display, item.nameZh, item.nameEn, item.code])
        })
        .slice(0, 12)
        .map((item) => {
          const display = zh ? item.nameZh : item.nameEn
          const added = usedCatalogItemIds.has(item.id)
          return {
            id: item.id,
            label: display,
            code: item.code,
            secondary: zh ? '本院常用' : 'Local common',
            disabled: added || adoptedItems.length >= 8,
            disabledReason: added ? (zh ? '已添加' : 'Added') : undefined,
            badge: added ? { text: zh ? '已添加' : 'Added', variant: 'secondary' as const } : undefined,
            item: { catalogItemId: item.id, code: item.code, display },
          }
        })
    }

    // Merge matching local common diagnoses first when typing pinyin abbreviations so doctors always get instant local hits.
    const seenIds = new Set<string>()
    const merged: InlineCatalogOption<DiagnosisCatalogSelection>[] = []
    for (const item of remoteItems) {
      seenIds.add(item.id)
      const inactive = item.status !== 'active'
      const added = usedCatalogItemIds.has(item.id)
      const selection: DiagnosisCatalogSelection = {
        catalogItemId: item.id,
        code: item.code,
        display: item.display,
        referenceConcept: diagnosisReferenceSnapshot(item),
      }
      merged.push({
        id: item.id,
        label: item.display,
        code: item.code,
        disabled: inactive || added || adoptedItems.length >= 8,
        disabledReason: added ? (zh ? '已添加' : 'Added') : inactive ? (zh ? '停用' : 'Inactive') : undefined,
        badge: added
          ? { text: zh ? '已添加' : 'Added', variant: 'secondary' as const }
          : inactive
            ? { text: zh ? '停用' : 'Inactive', variant: 'secondary' as const }
            : undefined,
        item: selection,
      })
    }
    if (query.length > 0) {
      for (const local of catalog) {
        if (seenIds.has(local.id)) continue
        const display = zh ? local.nameZh : local.nameEn
        if (!matchesInlineCatalogQuery(query, [display, local.nameZh, local.nameEn, local.code])) continue
        const added = usedCatalogItemIds.has(local.id)
        merged.unshift({
          id: local.id,
          label: display,
          code: local.code,
          secondary: zh ? '本院常用' : 'Local common',
          disabled: added || adoptedItems.length >= 8,
          disabledReason: added ? (zh ? '已添加' : 'Added') : undefined,
          badge: added ? { text: zh ? '已添加' : 'Added', variant: 'secondary' as const } : undefined,
          item: { catalogItemId: local.id, code: local.code, display },
        })
      }
    }
    return merged.slice(0, 15)
  }, [adoptedItems.length, catalog, remoteItems, searchInput, useLocalCatalog, usedCatalogItemIds, zh])

  const quickStripItems = useMemo(() => {
    if (readOnly || adoptedItems.length >= 8) return []
    return catalog
      .filter(item => !usedCatalogItemIds.has(item.id))
      .slice(0, 6)
      .map(item => ({
        id: item.id,
        label: zh ? item.nameZh : item.nameEn,
        ariaLabel: `${zh ? '快速添加诊断' : 'Quick add diagnosis'} ${zh ? item.nameZh : item.nameEn}`,
        title: item.code,
      }))
  }, [adoptedItems.length, catalog, readOnly, usedCatalogItemIds, zh])

  if (readOnly && state?.confirmation === undefined) {
    return (
      <section aria-labelledby="diagnosis-heading" className="flex flex-col gap-3" data-changeset-section="diagnosis" id={elementId} tabIndex={-1}>
        <h3 className="text-sm font-semibold" id="diagnosis-heading">{messages.diagnosisRecord}</h3>
      </section>
    )
  }

  const draftHeaderSection = (
    <section aria-label={zh ? '填写诊断' : 'Enter diagnosis'} className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold" id="diagnosis-heading">
          {messages.diagnosis}
          {adoptedItems.length > 0 ? (
            <Badge variant="outline">{zh ? `待签批 ${adoptedItems.length} / 8` : `${adoptedItems.length} / 8 pending`}</Badge>
          ) : null}
        </h3>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {adoptedItems.length > 0 ? (
            <Button
              agentResponsibility
              disabled={mutationPending}
              onClick={() => { void runGroupEdit([], true) }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon aria-hidden="true" />
              <span className="sr-only">{zh ? '清空待签批诊断' : 'Clear pending diagnoses'}</span>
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

      <InlineOrderGridFrame
        quickStrip={
          <InlineOrderGridQuickStrip
            agentResponsibility
            disabled={mutationPending}
            items={quickStripItems}
            label={zh ? '高频补选：' : 'Quick add:'}
            locale={locale}
            onPick={(catalogId) => {
              const found = catalogById.get(catalogId)
              if (!found) return
              void addEntry({
                catalogItemId: found.id,
                code: found.code,
                display: zh ? found.nameZh : found.nameEn,
              })
            }}
          />
        }
      >
        <div className="flex min-w-[42rem] flex-col [&>[data-changeset-row-mode]]:rounded-none [&>[data-changeset-row-mode]]:border-0 [&>[data-changeset-row-mode]+*]:border-t">
          <div className="grid grid-cols-[1.5rem_4.25rem_minmax(10rem,1.35fr)_6.25rem_minmax(5rem,0.7fr)_minmax(8.5rem,1fr)_1.5rem] items-center gap-2 border-b bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground">
            <span>#</span>
            <span>{messages.diagnosisRole}</span>
            <span>{messages.diagnosis}</span>
            <span>{zh ? '诊断状态' : 'Diagnosis status'}</span>
            <span>{zh ? '依据' : 'Evidence'}</span>
            <span>{messages.diagnosisNote}</span>
            <span className="sr-only">{zh ? '操作' : 'Actions'}</span>
          </div>

          {expiredRemovals.map(draft => (
            <CommittedRowRemoval
              key={draft.draftId}
              draft={draft}
              locale={locale}
              disabled={readOnly}
              pending={mutationPending}
              onDismiss={draftId => dxGroup && controller?.dismissDraft(dxGroup.groupId, draftId)}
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
            const currentStatus = entry.verificationStatus ?? 'provisional'
            const entryEvidence = entry.evidence ?? []
            const evidenceChoices = new Map(evidenceOptions.map(option => [evidenceKey(option.ref), option]))
            for (const ref of entryEvidence) {
              const key = evidenceKey(ref)
              if (!evidenceChoices.has(key)) {
                evidenceChoices.set(key, { ref, label: zh ? '依据已失效' : 'Unavailable', text: '' })
              }
            }

            return (
              <InlineDraftListRow
                actions={
                  !readOnly && removeDraft === undefined ? (
                    <Button
                      agentResponsibility
                      aria-label={`${zh ? '移除' : 'Remove'} ${info.display}`}
                      disabled={mutationPending}
                      onClick={() => removeEntry(entry.rowId)}
                      size="icon-xs"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2Icon aria-hidden="true" className="size-3.5" />
                    </Button>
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
                <div className="group/row flex min-w-0 flex-col gap-1 text-sm">
                  <div className="grid min-w-0 grid-cols-[1.5rem_4.25rem_minmax(10rem,1.35fr)_6.25rem_minmax(5rem,0.7fr)_minmax(8.5rem,1fr)] items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">{rowIndex + 1}</span>
                    <DiagnosisRoleControl
                      canPromote={!readOnly && removeDraft === undefined && entry.role === 'secondary' && currentStatus !== 'refuted'}
                      disabled={mutationPending}
                      display={info.display}
                      locale={locale}
                      onPromote={() => promoteDraftEntryToPrimary(entry.rowId)}
                      primaryLabel={messages.primaryDiagnosis}
                      role={entry.role}
                      secondaryLabel={messages.secondaryDiagnosis}
                    />
                    <div className="min-w-0 break-words">
                      <span className={currentStatus === 'refuted' ? 'text-muted-foreground line-through' : 'font-medium'}>
                        {info.display}
                      </span>
                      {entry.role === 'primary' && updateBadge}
                      <span className="ml-1.5 font-mono text-xs text-muted-foreground">{info.code}</span>
                    </div>

                    <div className="min-w-0">
                      {readOnly || removeDraft !== undefined ? (
                        <Badge variant={diagnosisStatusVariant(currentStatus)}>
                          {diagnosisStatusLabel(locale, currentStatus)}
                        </Badge>
                      ) : (
                        <InlineCellPillPopover
                          ariaLabel={`${zh ? '诊断状态' : 'Diagnosis status'} ${info.display}`}
                          label={diagnosisStatusLabel(locale, currentStatus)}
                          onOpenChange={(nextOpen) => {
                            setOpenStatusRowId(nextOpen ? entry.rowId : null)
                            if (!nextOpen && verifyPrimary && entry.role === 'primary') {
                              onVerificationClose?.()
                            }
                          }}
                          open={openStatusRowId === entry.rowId}
                          title={zh ? '切换诊断状态' : 'Diagnosis status'}
                          tone={statusPillTone(currentStatus)}
                          triggerDataAttrs={entry.role === 'primary' ? { 'data-primary-verification': '' } : undefined}
                          triggerRef={entry.role === 'primary' ? primaryStatusTriggerRef : undefined}
                        >
                          {(close) => (
                            <div className="flex flex-col gap-2">
                              <div className="flex flex-wrap gap-1">
                                {diagnosisVerificationOptions(locale).map((option) => {
                                  const isCurrent = option.value === currentStatus
                                  const primaryRefuted = entry.role === 'primary' && option.value === 'refuted'
                                  return (
                                    <Button
                                      key={option.value}
                                      agentResponsibility
                                      aria-pressed={isCurrent}
                                      disabled={mutationPending || primaryRefuted}
                                      onClick={() => {
                                        void updateRow(entry.rowId, { verificationStatus: option.value }).then((ok) => {
                                          if (ok) {
                                            close()
                                            if (verifyPrimary && entry.role === 'primary') onVerificationClose?.()
                                          }
                                        })
                                      }}
                                      size="xs"
                                      type="button"
                                      variant={isCurrent ? 'default' : 'outline'}
                                    >
                                      {option.label}
                                    </Button>
                                  )
                                })}
                              </div>
                              {entry.role === 'primary' ? (
                                <div className="flex flex-col gap-1.5 border-t pt-2">
                                  <p className="text-[11px] text-muted-foreground">
                                    {zh ? '已排除的诊断不能作为主诊断。' : 'A ruled-out diagnosis cannot be primary.'}
                                  </p>
                                  <Button
                                    agentResponsibility
                                    className="self-start"
                                    disabled={mutationPending}
                                    onClick={() => {
                                      void updateRow(entry.rowId, { role: 'secondary', verificationStatus: 'refuted' }).then((ok) => {
                                        if (ok) close()
                                      })
                                    }}
                                    size="xs"
                                    type="button"
                                    variant="ghost"
                                  >
                                    {zh ? '降为次诊断并标为已排除' : 'Demote to secondary & rule out'}
                                  </Button>
                                </div>
                              ) : null}
                            </div>
                          )}
                        </InlineCellPillPopover>
                      )}
                    </div>

                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      {entryEvidence.length > 0 ? (
                        <DiagnosisEvidenceLinks evidence={entryEvidence} options={evidenceOptions} locale={locale} />
                      ) : (readOnly || evidenceChoices.size === 0 ? <span className="text-xs text-muted-foreground">—</span> : null)}
                      {!readOnly && removeDraft === undefined && evidenceChoices.size > 0 ? (
                        <InlineCellPillPopover
                          ariaLabel={`${zh ? '关联诊断依据' : 'Link evidence'} ${info.display}`}
                          contentClassName="w-72"
                          label={
                            <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                              <PlusIcon aria-hidden="true" className="size-3" />
                              {zh ? '依据' : 'Evidence'}
                            </span>
                          }
                          onOpenChange={nextOpen => setOpenEvidenceRowId(nextOpen ? entry.rowId : null)}
                          open={openEvidenceRowId === entry.rowId}
                          title={zh ? '勾选诊断依据' : 'Select supporting evidence'}
                        >
                          {() => (
                            <div className="flex flex-col gap-1">
                              {Array.from(evidenceChoices, ([key, option]) => {
                                const active = entryEvidence.some(ref => evidenceKey(ref) === key)
                                return (
                                  <Button
                                    key={key}
                                    agentResponsibility
                                    aria-pressed={active}
                                    className="h-auto justify-start whitespace-normal py-1.5 text-left"
                                    disabled={mutationPending}
                                    onClick={() => {
                                      const nextEvidence = active
                                        ? entryEvidence.filter(ref => evidenceKey(ref) !== key)
                                        : [...entryEvidence, option.ref]
                                      void updateRow(entry.rowId, { evidence: nextEvidence })
                                    }}
                                    size="xs"
                                    title={option.text}
                                    type="button"
                                    variant={active ? 'secondary' : 'ghost'}
                                  >
                                    {active ? <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-info" /> : null}
                                    <span className="min-w-0 flex-1">{option.label}</span>
                                  </Button>
                                )
                              })}
                            </div>
                          )}
                        </InlineCellPillPopover>
                      ) : null}
                    </div>

                    <div className="min-w-0">
                      {readOnly || removeDraft !== undefined ? (
                        <span className="block truncate text-xs text-muted-foreground">{entry.note || '—'}</span>
                      ) : (
                        <InlineDiagnosisNoteCell
                          changesetRev={controller?.changeset?.rev ?? 0}
                          disabled={mutationPending}
                          display={info.display}
                          initialNote={entry.note ?? ''}
                          locale={locale}
                          onCommit={(nextNote, opts) => updateRowDetailed(entry.rowId, { note: nextNote }, opts.expectedRev)}
                        />
                      )}
                    </div>
                  </div>
                  <ListRowFieldDrafts
                    group={otherFieldsGroup}
                    rowId={entry.rowId}
                    controller={controller}
                    locale={locale}
                    disabled={readOnly}
                    previewGroup={previewGroup}
                  />
                </div>
              </InlineDraftListRow>
            )
          })}

          {[...statusSuggestions, ...agentAddRows.map(row => ({ ...row, status: undefined }))].map((suggestion) => {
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
                  scope: 'entry',
                  groupId: dxGroup.groupId,
                  draftId: draft.draftId,
                  ...(confirmStale ? { confirmStale: true } : {}),
                })}
                onDismiss={() => dxGroup && controller?.dismissDraft(dxGroup.groupId, draft.draftId)}
                pending={mutationPending}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{info.display}</span>
                  <span className="font-mono text-xs text-muted-foreground">{info.code}</span>
                  {status ? (
                    <span>{zh ? '改为' : 'Change to'} {diagnosisStatusLabel(locale, status)}</span>
                  ) : (
                    <span>{diagnosisRoleLabel(item, zh)} · {diagnosisStatusLabel(locale, item.verificationStatus)}</span>
                  )}
                </div>
                {!status && item.note ? <p className="text-xs text-muted-foreground">{item.note}</p> : null}
              </OutpatientSuggestionRow>
            )
          })}

          {!readOnly ? (
            <div className="border-t bg-info/5 px-3 py-2">
              <InlineCatalogAddRow
                agentResponsibility
                catalogType="diagnosis"
                disabled={mutationPending || adoptedItems.length >= 8}
                emptyText={zh ? '没有匹配的诊断记录' : 'No matching diagnoses'}
                errorMessage={referenceSearch.isError ? (zh ? '全局目录暂不可用，已切换本院常用目录。' : 'Global catalog unavailable; showing local common items.') : null}
                headerHint={zh ? '疾病诊断目录（名称 / 拼音 / ICD-10）' : 'Diagnosis catalog (name or ICD-10)'}
                inputAriaLabel={messages.addDiagnosis}
                items={catalogOptions}
                loading={referenceSearch.isFetching}
                onOpenChange={setSearchOpen}
                onRetry={() => referenceSearch.onSearch(searchInput.trim(), 1)}
                onSelect={selection => addEntry(selection)}
                onValueChange={setSearchInput}
                placeholder={adoptedItems.length >= 8
                  ? (zh ? '已达 8 条诊断上限' : 'Maximum of 8 diagnoses reached')
                  : (zh ? '搜索诊断名称、拼音或 ICD-10（/ 聚焦）…' : 'Search diagnosis or ICD-10 (press /)…')}
                retryLabel={zh ? '重试目录' : 'Retry'}
                value={searchInput}
              />
            </div>
          ) : null}

          {readOnly && expiredRemovals.length === 0 && adoptedItems.length === 0 && agentAddRows.length === 0 ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              {zh ? '暂无待签批诊断' : 'No pending diagnosis changes'}
            </p>
          ) : null}
        </div>
      </InlineOrderGridFrame>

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
      {editError === null ? null : (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{getWorkspaceErrorTitle(editError, messages, messages.operationFailed)}</AlertTitle>
          <AlertDescription>{getWorkspaceErrorMessage(editError, messages)}</AlertDescription>
        </Alert>
      )}

      <DoctorOrderWorkspace
        details={null}
        entry={readOnly ? null : draftHeaderSection}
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
                <DiagnosisHistory
                  confirmation={state.confirmation}
                  history={state.history}
                  locale={locale}
                />
              </div>
            </div>
            {confirmedEntries.length === 0 ? null : (
              <div className="min-w-0 overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">#</TableHead>
                      <TableHead className="w-24">{messages.diagnosisRole}</TableHead>
                      <TableHead>{messages.diagnosisDisplay}</TableHead>
                      <TableHead className="w-28">{messages.diagnosisCode}</TableHead>
                      <TableHead className="w-28">{zh ? '诊断状态' : 'Diagnosis status'}</TableHead>
                      <TableHead>{zh ? '依据' : 'Evidence'}</TableHead>
                      <TableHead>{messages.diagnosisNote}</TableHead>
                      {hasPrimaryVerificationAction ? (
                        <TableHead className="w-20 text-right">{zh ? '操作' : 'Actions'}</TableHead>
                      ) : null}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {confirmedEntries.map((entry, index) => {
                      const canVerifyPrimary = entry.role === 'primary'
                        && primaryCount === 0
                        && !usedCatalogItemIds.has(entry.catalogItemId)
                        && !readOnly
                      return (
                        <TableRow key={`${entry.catalogItemId}-${index}`}>
                          <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">{index + 1}</TableCell>
                          <TableCell>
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
                          </TableCell>
                          <TableCell className="whitespace-normal break-words font-medium">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={entry.verificationStatus === 'refuted' ? 'text-muted-foreground line-through' : undefined} data-agent-diagnosis-entry="">
                                {entry.display}
                              </span>
                              {canVerifyPrimary ? updateBadge : null}
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">{entry.code}</TableCell>
                          <TableCell>
                            <Badge variant={diagnosisStatusVariant(entry.verificationStatus)}>
                              {diagnosisStatusLabel(locale, entry.verificationStatus)}
                            </Badge>
                          </TableCell>
                          <TableCell className="whitespace-normal">
                            <DiagnosisEvidenceLinks evidence={entry.evidence} options={evidenceOptions} locale={locale} />
                          </TableCell>
                          <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                            {entry.note || (zh ? '未填写备注' : 'No note recorded')}
                          </TableCell>
                          {hasPrimaryVerificationAction ? (
                            <TableCell className="text-right">
                              {canVerifyPrimary ? (
                                <Button
                                  agentResponsibility
                                  data-primary-verification=""
                                  size="xs"
                                  variant="outline"
                                  aria-label={`${zh ? '核实主诊断' : 'Verify primary'} · ${entry.display}`}
                                  disabled={mutationPending || adoptedItems.length >= 8}
                                  onClick={() => editConfirmedEntries()}
                                  type="button"
                                >
                                  {zh ? '核实' : 'Verify'}
                                </Button>
                              ) : null}
                            </TableCell>
                          ) : null}
                        </TableRow>
                      )
                    })}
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
