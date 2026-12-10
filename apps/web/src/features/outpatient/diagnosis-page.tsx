import { ListRowFieldDrafts, useClinicalEditRevision } from '../clinical-proposal/index.ts'
import {
  diagnosisGroupItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetSignPreviewResult,
  type ClinicianFieldEditOperation,
  type DiagnosisGroupItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalCatalog, DiagnosisDraftEntry, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Input } from '@clinmesh/ui/components/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { CheckCircleIcon, CircleAlertIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { readReferenceDiagnosis } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  InlineDraftListRow,
  SectionDraftToolbar,
  countSafeUnadoptedDraftsInGroup,
  extractRowIssues,
  filterSafeAgentDrafts,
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
import { DoctorDraftEditorScope, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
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

function parseAdoptedDiagnosisItems(rawItems: unknown): DiagnosisGroupItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: DiagnosisGroupItem[] = []
  for (const raw of rawItems) {
    const parsed = diagnosisGroupItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items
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
  caseId,
  catalog,
  changesetController: propChangesetController,
  elementId,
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
  actions: DiagnosisPageActions
  catalog: ClinicalCatalog['diagnoses']
  changesetController?: ClinicalChangesetController | undefined
  elementId: string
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
    () => (dxGroup === undefined ? [] : filterSafeAgentDrafts('diagnosis-set', dxGroup.agentDrafts)),
    [dxGroup],
  )
  const unadoptedCount = countSafeUnadoptedDraftsInGroup(dxGroup)
  const hasNonStaleDrafts = safeDrafts.some(draft => !draft.stale)
  const latestTurnId = latestTurnIdInGroup(dxGroup)

  const agentAddRows = useMemo(() => (
    safeDrafts
      .filter(draft => draft.kind === 'list-add' || draft.kind === 'fill')
      .flatMap((draft) => {
        const parsed = parseAgentDiagnosisDraftItem(draft)
        return parsed === undefined ? [] : [{ draft, item: parsed }]
      })
  ), [safeDrafts])

  const removeDraftByRowId = useMemo(() => {
    const map = new Map<string, ChangesetAgentDraftEntry>()
    for (const draft of safeDrafts) {
      if (draft.kind === 'list-remove' && draft.rowId !== undefined) {
        map.set(draft.rowId, draft)
      }
    }
    return map
  }, [safeDrafts])

  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const confirmedById = useMemo(
    () => new Map((state?.confirmation?.entries ?? []).map(entry => [entry.catalogItemId, entry])),
    [state?.confirmation?.entries],
  )
  const referenceDisplayCache = useRef<Map<string, CachedDiagnosisDisplay>>(new Map())
  const referenceIds = [...new Set([...adoptedItems, ...agentAddRows.map(row => row.item)].map(item => item.catalogItemId))]
    .filter(id => !catalogById.has(id) && !confirmedById.has(id)).sort()
  const resolvedReferences = useQueries({ queries: referenceIds.map(conceptId => ({
    queryKey: ['reference-catalog', 'diagnoses', 'concept', conceptId],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const result = await readReferenceDiagnosis(conceptId, signal)
      return result.items.find(item => item.id === conceptId) ?? null
    },
    staleTime: 60_000,
    retry: false,
  })) })
  const referenceById = new Map(resolvedReferences.flatMap(query => query.data == null ? [] : [[query.data.id, query.data] as const]))

  const [editError, setEditError] = useState<Error | null>(null)
  const [recordQuery, setRecordQuery] = useState('')
  const [roleFilter, setRoleFilter] = useState<'all' | DiagnosisDraftEntry['role']>('all')
  const listSearchRef = useRef<HTMLInputElement>(null)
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

  const addEntry = async (selection: DiagnosisCatalogSelection, role: DiagnosisDraftEntry['role'], note: string): Promise<boolean> => {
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
              role: 'secondary',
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
        role,
        ...(trimmedNote.length === 0 ? {} : { note: trimmedNote }),
      },
    })
    return runGroupEdit(operations)
  }

  const applyEntryEdit = async (rowId: string, selection: DiagnosisCatalogSelection, role: DiagnosisDraftEntry['role'], note: string): Promise<boolean> => {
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
              role: 'secondary',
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
    if (remaining.length > 0 && !remaining.some(item => item.role === 'primary')) {
      const first = remaining[0]!
      operations.push({
        kind: 'upsert-row',
        fieldPath: 'diagnosis.items',
        rowId: first.rowId,
        value: {
          rowId: first.rowId,
          catalogItemId: first.catalogItemId,
          role: 'primary',
          ...(first.note === undefined ? {} : { note: first.note }),
        },
      })
    }
    void runGroupEdit(operations)
  }

  const editConfirmedEntries = () => {
    if (readOnly || mutationPending || state?.confirmation === undefined) return
    if (adoptedItems.length > 0) return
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
          role: entry.role,
          ...(entry.note !== undefined && entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
        },
      }
    })
    if (operations.length > 0) {
      void runGroupEdit(operations)
    }
  }

  const primaryCount = adoptedItems.filter(item => item.role === 'primary').length

  const confirmedEntries = state?.confirmation?.entries ?? []
  const visibleConfirmedEntries = confirmedEntries.filter((entry) => (
    (roleFilter === 'all' || entry.role === roleFilter)
    && `${entry.code} ${entry.display}`.toLocaleLowerCase().includes(recordQuery.trim().toLocaleLowerCase())
  ))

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
        <div className="flex flex-wrap items-center gap-2">
          <Button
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
            {messages.addDiagnosis}
          </Button>
          {adoptedItems.length > 0 ? (
            <Button
              disabled={mutationPending}
              onClick={() => { void runGroupEdit([], true) }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon aria-hidden="true" data-icon="inline-start" />
              {zh ? '清空待签批诊断' : 'Clear pending diagnoses'}
            </Button>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          {zh ? `最多 8 条 · 待签批 ${adoptedItems.length} 条` : `Up to 8 · ${adoptedItems.length} pending`}
        </p>
      </div>

      {!readOnly && adoptedItems.length > 0 && primaryCount !== 1 ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{messages.diagnosisPrimaryRequiredDescription}</AlertTitle>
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
            onConfirm={async (selection, role, note) => {
              const previous = composerEditRowId === undefined
                ? undefined
                : adoptedItems.find(item => item.rowId === composerEditRowId)
              const accepted = composerEditRowId === undefined
                ? await addEntry(selection, role, note)
                : await applyEntryEdit(composerEditRowId, selection, role, note)
              if (!accepted) return false
              commit()
              if (previous?.catalogItemId !== selection.catalogItemId) dismissDraftItem(selection.catalogItemId)
              return true
            }}
            onOpenChange={setComposerOpen}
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
                        <Button
                          aria-label={`${zh ? '编辑待签批诊断' : 'Edit pending diagnosis'} ${info.display}`}
                          className="h-auto whitespace-normal text-left"
                          disabled={mutationPending}
                          onClick={() => setComposerEditRowId(entry.rowId)}
                          type="button"
                          variant="ghost"
                        >
                          {info.display} · {entry.role === 'primary' ? messages.primaryDiagnosis : messages.secondaryDiagnosis}
                        </Button>
                        {entry.note ? <p className="break-words text-xs text-muted-foreground">{entry.note}</p> : null}
                      </div>
                      <Button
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

  const pendingSection = (
    <section aria-label={zh ? '待签批诊断清单' : 'Pending diagnosis changes'} className="flex min-w-0 flex-col gap-2.5">
      {!readOnly && unadoptedCount > 0 && dxGroup !== undefined ? (
        <SectionDraftToolbar
          disabled={readOnly}
          hasNonStaleDrafts={hasNonStaleDrafts}
          latestTurnId={latestTurnId}
          locale={locale}
          onAdoptAll={() => {
            controller?.adoptMutation.mutate({ scope: 'section', groupId: dxGroup.groupId })
          }}
          onUndoTurn={(turnId) => {
            controller?.dismissMutation.mutate({ mode: 'turn', turnId })
          }}
          pending={mutationPending}
          unadoptedCount={unadoptedCount}
        />
      ) : null}

      {adoptedItems.length === 0 && agentAddRows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {zh ? '暂无待签批诊断，点击“添加诊断”后在底部签批栏统一签署。' : 'No pending diagnosis changes yet.'}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {adoptedItems.map((entry) => {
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
                        {zh ? '编辑' : 'Edit'}
                      </Button>
                      <Button
                        aria-label={`${zh ? '移除' : 'Remove'} ${info.display}`}
                        disabled={mutationPending}
                        onClick={() => removeEntry(entry.rowId)}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        {zh ? '移除' : 'Remove'}
                      </Button>
                    </div>
                  ) : null
                }
                disabled={readOnly}
                fieldPath={`diagnosis.items[${entry.rowId}]`}
                issues={issues}
                key={entry.rowId}
                locale={locale}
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
                    : () => controller?.dismissMutation.mutate({ mode: 'entries', draftIds: [removeDraft.draftId] })
                }
                pending={mutationPending}
                stale={removeDraft?.stale ?? false}
              >
                <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={entry.role === 'primary' ? 'default' : 'secondary'}>
                      {entry.role === 'primary' ? messages.primaryDiagnosis : messages.secondaryDiagnosis}
                    </Badge>
                    <span className="font-medium text-foreground break-words">{info.display}</span>
                    <span className="font-mono text-xs text-muted-foreground">{info.code}</span>
                  </div>
                  {entry.note ? <p className="text-xs text-muted-foreground break-words">{entry.note}</p> : null}
                  <ListRowFieldDrafts group={dxGroup} rowId={entry.rowId} controller={controller} locale={locale} disabled={readOnly} previewGroup={previewGroup} />
                </div>
              </InlineDraftListRow>
            )
          })}

          {agentAddRows.map(({ draft, item }) => {
            const info = resolveDisplay(item.catalogItemId)
            const issues = extractRowIssues({
              rowId: item.rowId,
              draft,
              previewGroup,
            })
            return (
              <InlineDraftListRow
                disabled={readOnly}
                fieldPath={draft.fieldPath}
                issues={issues}
                key={draft.draftId}
                locale={locale}
                mode="agent-add"
                onAdopt={(confirmStale) => {
                  if (dxGroup === undefined) return
                  controller?.adoptMutation.mutate({
                    scope: 'entry',
                    groupId: dxGroup.groupId,
                    draftId: draft.draftId,
                    ...(confirmStale ? { confirmStale: true } : {}),
                  })
                }}
                onDismiss={() => {
                  controller?.dismissMutation.mutate({ mode: 'entries', draftIds: [draft.draftId] })
                }}
                pending={mutationPending}
                stale={draft.stale}
              >
                <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={item.role === 'primary' ? 'default' : 'secondary'}>
                      {item.role === 'primary' ? messages.primaryDiagnosis : messages.secondaryDiagnosis}
                    </Badge>
                    <span className="font-medium text-foreground break-words">{info.display}</span>
                    <span className="font-mono text-xs text-muted-foreground">{info.code}</span>
                  </div>
                  {item.note ? <p className="text-xs text-muted-foreground break-words">{item.note}</p> : null}
                </div>
              </InlineDraftListRow>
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
      aria-labelledby="diagnosis-heading"
      className="flex flex-col gap-4"
      data-changeset-section="diagnosis"
      id={elementId}
      tabIndex={-1}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold" id="diagnosis-heading">{messages.diagnosisRecord}</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {confirmedEntries.length === 0
              ? (zh ? '搜索疾病目录，填写本次就诊的主次诊断' : 'Search the disease catalog and record the encounter diagnoses')
              : (zh
                  ? `共 ${confirmedEntries.length} 条已确认诊断 · ${confirmedEntries.filter(entry => entry.role === 'primary').length} 条主诊断`
                  : `${confirmedEntries.length} confirmed diagnoses · ${confirmedEntries.filter(entry => entry.role === 'primary').length} primary`)}
          </p>
        </div>
      </div>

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
                      ? `第 ${state.confirmation.revisionNumber} 次确认`
                      : `Revision ${state.confirmation.revisionNumber}`}
                  </span>
                </p>
                {readOnly ? null : (
                  <Button
                    disabled={mutationPending || adoptedItems.length > 0}
                    onClick={editConfirmedEntries}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {zh ? '修改已确认诊断' : 'Edit confirmed diagnoses'}
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {readOnly
                  ? `${messages.diagnosisConfirmedAt} · ${state.confirmation.confirmedAt}`
                  : (zh
                      ? '本次就诊结束前仍可继续修改；再次签批会保留上一轮记录。'
                      : 'You can keep editing until the encounter ends; re-signing preserves the previous revision.')}
              </p>
            </div>
            {readOnly ? null : (
              <DoctorRecordReviewNotice
                authoredAt={state.confirmation.confirmedAt}
                caseId={caseId}
                locale={locale}
                onReview={editConfirmedEntries}
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label={zh ? '搜索本次诊断' : 'Search encounter diagnoses'}
                className="min-w-[12rem] flex-1"
                onChange={event => setRecordQuery(event.currentTarget.value)}
                placeholder={zh ? '疾病名称或编码' : 'Disease name or code'}
                ref={listSearchRef}
                value={recordQuery}
              />
              <ToggleGroup
                aria-label={zh ? '筛选诊断' : 'Filter diagnoses'}
                className="max-w-full flex-wrap"
                data-view-switch=""
                onValueChange={(value) => {
                  const next = value[0]
                  if (next === 'all' || next === 'primary' || next === 'secondary') setRoleFilter(next)
                }}
                size="sm"
                spacing={1}
                value={[roleFilter]}
                variant="outline"
              >
                <ToggleGroupItem value="all">{zh ? '全部' : 'All'}</ToggleGroupItem>
                <ToggleGroupItem value="primary">{messages.primaryDiagnosis}</ToggleGroupItem>
                <ToggleGroupItem value="secondary">{messages.secondaryDiagnosis}</ToggleGroupItem>
              </ToggleGroup>
            </div>
            {visibleConfirmedEntries.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{zh ? '没有匹配的诊断' : 'No matching diagnoses'}</EmptyTitle>
                  <EmptyDescription>
                    {zh ? '搜索与筛选不会删除本次诊断。' : 'Search and filters do not remove encounter diagnoses.'}
                  </EmptyDescription>
                </EmptyHeader>
                <Button onClick={() => { setRecordQuery(''); setRoleFilter('all') }} size="sm" type="button" variant="outline">
                  {zh ? '查看全部诊断' : 'View all diagnoses'}
                </Button>
              </Empty>
            ) : (
              <div className="min-w-0 overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-24">{messages.diagnosisRole}</TableHead>
                      <TableHead>{messages.diagnosisDisplay}</TableHead>
                      <TableHead className="w-28">{messages.diagnosisCode}</TableHead>
                      <TableHead>{messages.diagnosisNote}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleConfirmedEntries.map((entry, index) => (
                      <TableRow key={`${entry.catalogItemId}-${index}`}>
                        <TableCell>
                          <Badge variant={entry.role === 'primary' ? 'default' : 'secondary'}>
                            {entry.role === 'primary' ? messages.primaryDiagnosis : messages.secondaryDiagnosis}
                          </Badge>
                        </TableCell>
                        <TableCell className="whitespace-normal break-words font-medium">
                          <span data-agent-diagnosis-entry="">{entry.display}</span>
                        </TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">{entry.code}</TableCell>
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
