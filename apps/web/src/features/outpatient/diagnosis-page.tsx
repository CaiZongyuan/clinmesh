import type { DoctorRecommendationSuggestion } from '@clinmesh/contracts/doctor-recommendations'
import { diagnosisDraftEntrySchema, type ClinicalCatalog, type DiagnosisDraftEntry, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { CheckCircleIcon, CircleAlertIcon, PencilIcon, PlusIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { searchReferenceDiagnoses } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  DiagnosisComposerDialog,
  diagnosisReferenceSnapshot,
  type DiagnosisCatalogSelection,
  type DiagnosisComposerTarget,
  type ReferenceCatalogSearches,
} from './catalog-picker-dialogs.tsx'
import { DoctorDraftEditorScope, useDoctorDraftItemEdit } from './doctor-draft-fields.tsx'
import { useDoctorPreparation } from './doctor-preparation-state.tsx'
import { DoctorRecommendationsPanel, type ManualPreparedItem, type PreparationDraft } from './doctor-recommendations.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import { DoctorRecordReviewNotice } from './doctor-record-review-notice.tsx'
import { useAutosave } from '../../shell/use-autosave.ts'
import { changedDiagnosisEditors, useDiagnosisComposerDraft, useDiagnosisDraft, type DiagnosisDraftLine } from './diagnosis-draft-storage.ts'
import { useInvestigationConfirmationIntent, useInvestigationPreferences } from './investigation-draft-storage.ts'
import { PendingEditorChangesNotice } from './pending-editor-changes.tsx'
import { DiagnosisVerificationBadge, type DiagnosisVerificationStatus } from './diagnosis-verification.tsx'
import { DiagnosisHistory } from './diagnosis-history.tsx'
import { DiagnosisRoleControl, sortDiagnosesPrimaryFirst } from './diagnosis-role-control.tsx'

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

function diagnosisNameMatches(suggestion: string, candidate: string) {
  const name = suggestion.normalize('NFKC').trim()
  const catalogName = candidate.normalize('NFKC').trim()
  return catalogName === name || catalogName === name.replace(/\s*\([A-Z][A-Z0-9-]*\)$/, '').trim()
}

export function DiagnosisPage({ actions, caseId, catalog, elementId, encounter, locale, messages, readOnly, recommendationRevision, recommendationScope, referenceSearch, state }: {
  caseId: string
  actions: DiagnosisPageActions
  catalog: ClinicalCatalog['diagnoses']
  elementId: string
  encounter?: { id: string; versionId: string } | undefined
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  readOnly: boolean
  recommendationRevision?: string | undefined
  recommendationScope?: string | undefined
  referenceSearch: ReferenceCatalogSearches['diagnoses']
  state: DoctorCaseDetail['diagnosis']
}): React.JSX.Element {
  const dismissDraftItem = useDoctorDraftItemEdit()

  const preparationSubmitting = useDoctorPreparation()?.submitting('diagnosis') ?? false
  const [discardPending, setDiscardPending] = useState(false)
  const operationPending = actions.save.pending || actions.confirm.pending || preparationSubmitting || discardPending
  const catalogById = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog])
  const draftScope = JSON.stringify([recommendationScope, caseId, encounter?.id, 'diagnosis'])
  const pack = usePackPanelSupport({ caseId, enabled: !readOnly, kind: 'diagnosis', revision: recommendationRevision, scope: recommendationScope })
  const activeDraftScope = useRef<string | undefined>(draftScope)
  activeDraftScope.current = draftScope
  useEffect(() => {
    activeDraftScope.current = draftScope
    return () => { activeDraftScope.current = undefined }
  }, [draftScope])
  const privateDraft = useDiagnosisDraft(draftScope, sortDiagnosesPrimaryFirst((state?.draft?.entries ?? []).map((entry, index) => ({
    ...entry, key: `saved-${index}`, note: entry.note ?? '', verificationStatus: entry.verificationStatus,
  }))))
  const composerDraft = useDiagnosisComposerDraft(draftScope)
  const preferences = useInvestigationPreferences(draftScope)
  const originalIntent = useInvestigationConfirmationIntent(draftScope, { caseId, kind: 'diagnosis', encounterId: encounter?.id })
  const recoveryPending = originalIntent.value !== null || originalIntent.failed
  const pending = operationPending || recoveryPending || privateDraft.failed || composerDraft.failed || preferences.failed
  const { entries, dirty } = privateDraft.value
  const pendingEditors = changedDiagnosisEditors(entries, composerDraft.editors)
  const pendingEditorKeys = new Set(pendingEditors.map(({ entry }) => entry.key))
  const pendingEditorChanges = pendingEditors.length > 0
  const pendingEditorMessage = locale === 'zh-CN' ? '有未保存诊断编辑，请保存修改后再确认。' : 'Save the pending diagnosis edits before confirming.'
  const currentEntriesRef = useRef(entries)
  currentEntriesRef.current = entries
  const saveEntries = (update: (previous: DiagnosisDraftLine[]) => DiagnosisDraftLine[], dirty = true) => {
    const before = currentEntriesRef.current, next = sortDiagnosesPrimaryFirst(update(before))
    if (!privateDraft.save(({ discard: _discard, ...previous }) => ({ ...previous, entries: next, dirty }))) return false
    currentEntriesRef.current = next
    const rebased = composerDraft.rebaseEditors(before, next)
    if (rebased) setPendingEditError(undefined)
    return rebased
  }
  const setDirty = (dirty: boolean) => privateDraft.save(previous => ({ ...previous, dirty }))
  // undefined 编辑索引表示连续新增；同窗回看使用稳定条目 key。
  const [composerOpen, setComposerOpen] = useState(false)
  const [composerEditIndex, setComposerEditIndex] = useState<number>()
  const [validationFocus, setValidationFocus] = useState<{ field: 'catalogItemId' | 'role' | 'note' | 'verificationStatus'; revision: number }>()
  const [pendingEditError, setPendingEditError] = useState<string>()
  const [revisionMode, setRevisionMode] = useState(false)
  const [clearDraftOpen, setClearDraftOpen] = useState(false)
  const [clearDraftFailed, setClearDraftFailed] = useState(false)
  useEffect(() => {
    setRevisionMode(false)
  }, [caseId])
  const composerRevision = JSON.stringify([composerDraft.value, composerDraft.editors])
  const clearPrivateDraft = () => {
    if (activeDraftScope.current !== draftScope) return
    setDiscardPending(false)
    if (!saveEntries(() => [], false) || !composerDraft.clear()
      || !preferences.save(previous => ({ ...previous, edits: Object.fromEntries(Object.entries(previous.edits).filter(([, edit]) => !edit.formOwned)) }))) {
      setClearDraftFailed(true); return
    }
    setComposerEditIndex(undefined); setValidationFocus(undefined); setPendingEditError(undefined)
    setRevisionMode(false); setClearDraftFailed(false); setClearDraftOpen(false)
  }
  // 切页、刷新或响应丢失可能跳过动作回调；仅消费原丢弃意图仍拥有的输入。
  const discarded = privateDraft.value.discard
  useEffect(() => {
    if (discarded === undefined || state === undefined || state.draft !== undefined
      || state.draftVersion <= discarded.expectedDraftVersion
      || state.confirmation?.id !== discarded.confirmationId || composerRevision !== discarded.composerRevision) return
    clearPrivateDraft()
  }, [discarded, state, composerRevision])
  // 当临床诊断在外部被正式确认/更新（例如通过 AI 助手一键确认卡片落库）且服务端草稿已清空时，
  // 自动清理浏览器本地残留的修订草稿并退出修订编辑态，避免医生误以为修订诊断未确认而重复提交。
  const prevConfirmationMetaRef = useRef<{ caseId: string; id: string | undefined; revisionNumber: number }>({
    caseId,
    id: state?.confirmation?.id,
    revisionNumber: state?.confirmation?.revisionNumber ?? 0,
  })
  useEffect(() => {
    const prev = prevConfirmationMetaRef.current
    const nextId = state?.confirmation?.id
    const nextRevisionNumber = state?.confirmation?.revisionNumber ?? 0
    prevConfirmationMetaRef.current = { caseId, id: nextId, revisionNumber: nextRevisionNumber }
    if (
      prev.caseId === caseId
      && nextId !== undefined
      && (nextId !== prev.id || nextRevisionNumber > prev.revisionNumber)
      && state?.draft === undefined
      && (entries.length > 0 || revisionMode || dirty)
    ) {
      clearPrivateDraft()
    }
  }, [caseId, dirty, entries.length, revisionMode, state?.confirmation?.id, state?.confirmation?.revisionNumber, state?.draft])
  const usedCatalogItemIds = new Set(entries.map(entry => entry.catalogItemId))
  const unavailableDiagnosis = (catalogItemId: string, referenceConcept: DiagnosisDraftEntry['referenceConcept']) => {
    if (referenceSearch.data?.items.some(item => item.id === catalogItemId && item.status === 'inactive')) return messages.recommendationDiagnosisUnavailable
    // 已恢复的私稿可能缺少目录元数据；仅补校验依据，保留医生尚未保存的临床输入。
    const reference = referenceConcept
      ?? state?.draft?.entries.find(entry => entry.catalogItemId === catalogItemId)?.referenceConcept
      ?? state?.confirmation?.entries.find(entry => entry.catalogItemId === catalogItemId)?.referenceConcept
    if (!catalogById.has(catalogItemId) && (reference?.id !== catalogItemId || reference.sourceLocator === 'operational:diagnosis_catalog')) return messages.recommendationDiagnosisUnavailable
    return undefined
  }
  const recommendationUnavailableReason = (suggestion: DoctorRecommendationSuggestion) => {
    if (readOnly || suggestion.kind !== 'diagnosis') return messages.recommendationDiagnosisUnavailable
    if (usedCatalogItemIds.has(suggestion.catalogItemId)) return messages.recommendationDiagnosisDuplicate
    if (entries.length >= 8) return messages.recommendationDiagnosisLimit
    return unavailableDiagnosis(suggestion.catalogItemId, suggestion.referenceConcept)
  }
  const addEntry = (selection: DiagnosisCatalogSelection, role: DiagnosisDraftEntry['role'], note: string, verificationStatus: DiagnosisVerificationStatus) => {
    if (pending || readOnly) return false
    if (role === 'primary' && verificationStatus === 'refuted') return false
    if (currentEntriesRef.current.length >= 8 || currentEntriesRef.current.some(entry => entry.catalogItemId === selection.catalogItemId)) return false
    const key = globalThis.crypto.randomUUID()
    return saveEntries(current => {
      const next = [...current, {
        catalogItemId: selection.catalogItemId,
        key,
        note,
        snapshotCode: selection.code, snapshotDisplay: selection.display,
        ...(selection.referenceConcept === undefined
          ? {}
          : { referenceConcept: selection.referenceConcept }),
        role, verificationStatus,
      }]
      // 与主次切换同一互斥语义：新的主诊断让位既有主诊断。
      return role === 'primary'
        ? next.map(entry => entry.key !== key && entry.role === 'primary' ? { ...entry, role: 'secondary' } : entry)
        : next
    })
  }
  const applyEntryEdit = (index: number, selection: DiagnosisCatalogSelection, role: DiagnosisDraftEntry['role'], note: string, verificationStatus: DiagnosisVerificationStatus) => {
    if (pending || readOnly || entries[index] === undefined || entries.some((entry, entryIndex) => entryIndex !== index && entry.catalogItemId === selection.catalogItemId)) return false
    if (role === 'primary' && verificationStatus === 'refuted') return false
    const nextRole = verificationStatus !== 'refuted' && entries[index].role === 'primary' && role === 'secondary' && !entries.some((entry, entryIndex) => entryIndex !== index && entry.role === 'primary') ? 'primary' : role
    return saveEntries(current => current.map((line, lineIndex) => {
      if (lineIndex !== index) return nextRole === 'primary' && line.role === 'primary' ? { ...line, role: 'secondary' } : line
      const {
        referenceConcept: _previousReference,
        snapshotCode: _previousCode,
        snapshotDisplay: _previousDisplay,
        ...withoutReference
      } = line
      return {
        ...withoutReference,
        catalogItemId: selection.catalogItemId,
        role: nextRole, verificationStatus,
        note,
        snapshotCode: selection.code, snapshotDisplay: selection.display,
        ...(selection.referenceConcept === undefined
          ? {}
          : { referenceConcept: selection.referenceConcept }),
      }
    }))
  }
  const removeEntry = (index: number) => {
    if (pending || readOnly) return false
    return saveEntries(current => {
      const remaining = current.filter((_, entryIndex) => entryIndex !== index)
      if (remaining.length > 0 && !remaining.some(entry => entry.role === 'primary')) {
        const first = remaining.findIndex(entry => entry.verificationStatus !== 'refuted')
        if (first >= 0) remaining[first] = { ...remaining[first]!, role: 'primary' }
      }
      return remaining
    })
  }
  const changePreparedEntry = ({ label, value }: ManualPreparedItem) => {
    if (value.kind !== 'diagnosis' || value.role === null || pending) return false
    const existing = currentEntriesRef.current.find(entry => entry.catalogItemId === value.catalogItemId)
    if (value.role === 'primary' && value.verificationStatus === 'refuted') return false
    if (existing !== undefined && existing.role === value.role && existing.verificationStatus === (value.verificationStatus) && existing.note.trim() === (value.note ?? '').trim()
      && JSON.stringify(existing.referenceConcept) === JSON.stringify(value.referenceConcept)) return true
    const role = value.role
    return saveEntries(current => {
      const previous = current.find(entry => entry.catalogItemId === value.catalogItemId)
      const line: DiagnosisDraftLine = {
        catalogItemId: value.catalogItemId, key: previous?.key ?? globalThis.crypto.randomUUID(),
        note: value.note ?? '', role, verificationStatus: value.verificationStatus,
        ...(previous?.snapshotCode === undefined ? {} : { snapshotCode: previous.snapshotCode }),
        snapshotDisplay: previous?.snapshotDisplay ?? label,
        ...(value.referenceConcept === undefined ? {} : { referenceConcept: value.referenceConcept }),
      }
      const updated = previous === undefined ? [...current, line] : current.map(entry => entry.key === previous.key ? line : entry)
      return role === 'primary' ? updated.map(entry => entry.key !== line.key && entry.role === 'primary'
        ? { ...entry, role: 'secondary' } : entry) : updated
    })
  }
  const removePreparedEntry = (value: PreparationDraft) => {
    if (value.kind !== 'diagnosis' || pending) return
    const index = entries.findIndex(entry => entry.catalogItemId === value.catalogItemId)
    if (index !== -1) removeEntry(index)
  }
  const consumePreparedEntries = (values: PreparationDraft[]) => {
    const remaining = entries.filter(entry => !values.some(value => value.kind === 'diagnosis'
      && value.catalogItemId === entry.catalogItemId && value.role === entry.role && (value.verificationStatus) === entry.verificationStatus && (value.note ?? '') === entry.note.trim()))
    if (remaining.length === entries.length) return true
    const saved = saveEntries(() => remaining, remaining.length > 0)
    if (saved && remaining.length === 0) setRevisionMode(false)
    return saved
  }
  const promoteToPrimary = (catalogItemId: string) => {
    if (pending || readOnly || entries.find(entry => entry.catalogItemId === catalogItemId)?.verificationStatus === 'refuted') return
    saveEntries(current => current.map(entry => ({
      ...entry,
      role: entry.catalogItemId === catalogItemId ? 'primary' : 'secondary',
    })))
  }
  const promoteConfirmedToPrimary = (catalogItemId: string) => {
    if (pending || readOnly || state?.confirmation === undefined) return
    const target = state.confirmation.entries.find(entry => entry.catalogItemId === catalogItemId)
    if (target === undefined || target.role === 'primary' || target.verificationStatus === 'refuted') return
    const confirmed = state.confirmation.entries.map((entry, index) => ({
      catalogItemId: entry.catalogItemId,
      key: `confirmed-${index}`,
      note: entry.note ?? '',
      role: entry.catalogItemId === catalogItemId ? 'primary' as const : 'secondary' as const,
      verificationStatus: entry.verificationStatus,
      snapshotCode: entry.code,
      snapshotDisplay: entry.display,
      ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
    }))
    if (saveEntries(() => confirmed)) setRevisionMode(true)
  }
  const submittedEntries = (): DiagnosisDraftEntry[] => entries.map(({
    key: _key,
    note,
    snapshotCode: _snapshotCode,
    snapshotDisplay: _snapshotDisplay,
    ...entry
  }) => ({
    ...entry,
    ...(note.trim().length === 0 ? {} : { note: note.trim() }),
  }))
  const primaryCount = entries.filter(entry => entry.role === 'primary').length
  const valid = entries.length > 0
    && entries.every(entry => entry.catalogItemId.length > 0 && !(entry.role === 'primary' && entry.verificationStatus === 'refuted'))
    && primaryCount === 1
  const currentEntries = submittedEntries()
  const currentRevision = JSON.stringify(currentEntries)
  const saveStatus = actions.save.error !== null
    ? messages.autosaveFailed
    : actions.save.pending
      ? messages.autosaveSaving
      : dirty
        ? messages.autosavePending
        : state?.draft === undefined ? '' : messages.autosaveSaved
  const retrySave = actions.save.error === null ? null : (
    <Button disabled={!valid || pending} onClick={() => actions.save.onSubmit(currentEntries)} size="sm" type="button" variant="outline">
      {locale === 'zh-CN' ? '重试保存' : 'Retry save'}
    </Button>
  )
  const saveError = actions.save.error === null ? null : (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{getWorkspaceErrorTitle(actions.save.error, messages, messages.operationFailed)}</AlertTitle>
      <AlertDescription>{getWorkspaceErrorMessage(actions.save.error, messages)}</AlertDescription>
    </Alert>
  )
  useEffect(() => {
    if (!privateDraft.failed && dirty && actions.save.success && actions.save.savedRevision === currentRevision) setDirty(false)
  }, [actions.save.savedRevision, actions.save.success, currentRevision])
  useAutosave({
    delayMs: 800,
    enabled: !readOnly && !clearDraftOpen && dirty && valid && !pending,
    onSave: () => actions.save.onSubmit(currentEntries),
    revision: `${state?.draftVersion ?? 0}:${currentRevision}`,
  })
  const hasRevisionDraft = entries.length > 0 || revisionMode || dirty || state?.draft !== undefined
  const editConfirmedEntries = () => {
    if (pending || readOnly || state?.confirmation === undefined) return false
    if (hasRevisionDraft) {
      setRevisionMode(true)
      return true
    }
    const confirmed = state.confirmation.entries.map((entry, index) => ({
      catalogItemId: entry.catalogItemId, key: `confirmed-${index}`, note: entry.note ?? '', role: entry.role, verificationStatus: entry.verificationStatus,
      snapshotCode: entry.code, snapshotDisplay: entry.display,
      ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
    }))
    if (!saveEntries(() => confirmed)) return false
    setRevisionMode(true)
    return true
  }
  const entryDisplay = (entry: DiagnosisDraftLine) => {
    const local = catalogById.get(entry.catalogItemId)
    return {
      key: entry.key,
      code: entry.referenceConcept?.code ?? entry.snapshotCode ?? local?.code ?? entry.catalogItemId,
      display: entry.referenceConcept?.display
        ?? entry.snapshotDisplay
        ?? (locale === 'zh-CN' ? local?.nameZh : local?.nameEn)
        ?? entry.catalogItemId,
    }
  }
  const locatePendingEditor = (key: string, field?: 'catalogItemId' | 'role' | 'note' | 'verificationStatus') => {
    const index = currentEntriesRef.current.findIndex(entry => entry.key === key)
    if (index < 0) return
    setComposerEditIndex(index)
    setValidationFocus(previous => field === undefined ? undefined : { field, revision: (previous?.revision ?? 0) + 1 })
    setComposerOpen(true)
  }
  const savePendingEditors = () => {
    if (pending || readOnly || pendingEditors.length === 0) return
    const changed = new Map(pendingEditors.map(item => [item.entry.key, item]))
    const promoted = pendingEditors.filter(({ entry, editor }) => entry.role !== 'primary' && editor.role === 'primary')
    const reject = (key: string, field: 'catalogItemId' | 'role' | 'note' | 'verificationStatus', message: string) => {
      setPendingEditError(message)
      locatePendingEditor(key, field)
    }
    if (promoted.length > 1) {
      reject(promoted[0]!.entry.key, 'role', messages.diagnosisPrimaryRequiredDescription)
      return
    }
    const promotedKey = promoted[0]?.entry.key
    const next = entries.map(entry => {
      const editor = changed.get(entry.key)?.editor
      const nextRole = promotedKey === undefined ? editor?.role ?? entry.role : entry.key === promotedKey ? 'primary' as const : 'secondary' as const
      if (editor === undefined) return entry.role === nextRole ? entry : { ...entry, role: nextRole }
      const { referenceConcept: _previousReference, ...base } = entry
      return {
        ...base, catalogItemId: editor.catalogItemId, note: editor.note.trim(), role: nextRole, verificationStatus: editor.verificationStatus,
        snapshotCode: editor.code, snapshotDisplay: editor.display,
        ...(editor.referenceConcept === undefined ? {} : { referenceConcept: editor.referenceConcept }),
      }
    })
    const duplicates = next.filter((entry, index) => next.some((other, otherIndex) => otherIndex !== index && other.catalogItemId === entry.catalogItemId))
    const duplicate = duplicates.find(entry => pendingEditorKeys.has(entry.key)) ?? duplicates[0]
    if (duplicate !== undefined) {
      reject(duplicate.key, 'catalogItemId', messages.recommendationDiagnosisDuplicate)
      return
    }
    for (const entry of next) {
      if (entry.role === 'primary' && entry.verificationStatus === 'refuted') {
        reject(entry.key, 'verificationStatus', locale === 'zh-CN' ? '已排除的诊断不能作为主诊断。' : 'A ruled-out diagnosis cannot be primary.')
        return
      }
      const unavailable = unavailableDiagnosis(entry.catalogItemId, entry.referenceConcept)
      if (unavailable !== undefined) { reject(entry.key, 'catalogItemId', unavailable); return }
      const parsed = diagnosisDraftEntrySchema.safeParse({
        catalogItemId: entry.catalogItemId, role: entry.role, verificationStatus: entry.verificationStatus,
        ...(entry.note.trim() ? { note: entry.note.trim() } : {}),
        ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
      })
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path[0]
        if (field === 'note') {
          reject(entry.key, 'note', zh ? '诊断备注最多 500 个字符。' : 'Diagnosis notes can contain up to 500 characters.')
        } else if (field === 'role') {
          reject(entry.key, 'role', zh ? '请选择有效的诊断类型。' : 'Select a valid diagnosis role.')
        } else if (field === 'verificationStatus') {
          reject(entry.key, 'verificationStatus', zh ? '请选择有效的诊断状态。' : 'Select a valid diagnosis status.')
        } else {
          reject(entry.key, 'catalogItemId', zh ? '请从诊断目录重新选择条目。' : 'Select the diagnosis again from the catalog.')
        }
        return
      }
    }
    if (next.filter(entry => entry.role === 'primary').length !== 1) {
      reject(pendingEditors[0]!.entry.key, 'role', messages.diagnosisPrimaryRequiredDescription)
      return
    }
    if (saveEntries(() => next)) setPendingEditError(undefined)
  }
  const displayedEntries: DiagnosisDraftLine[] = sortDiagnosesPrimaryFirst(state?.confirmation?.entries.map((entry, index) => ({
    catalogItemId: entry.catalogItemId,
    key: entries.find(line => line.catalogItemId === entry.catalogItemId)?.key ?? `confirmed-${index}`,
    note: entry.note ?? '',
    ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
    role: entry.role, verificationStatus: entry.verificationStatus,
    snapshotCode: entry.code,
    snapshotDisplay: entry.display,
  })) ?? [])
  const composerTarget = useMemo<DiagnosisComposerTarget | undefined>(() => {
    const entry = composerEditIndex === undefined ? undefined : entries[composerEditIndex]
    if (entry === undefined) return undefined
    const diagnosis = entryDisplay(entry)
    return {
      key: entry.key,
      catalogItemId: entry.catalogItemId,
      code: diagnosis.code,
      display: diagnosis.display,
      note: entry.note,
      ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
      role: entry.role, verificationStatus: entry.verificationStatus,
    }
  }, [catalogById, composerEditIndex, entries, locale])
  const composerDefaultRole: DiagnosisDraftEntry['role'] = entries.some(entry => entry.role === 'primary') ? 'secondary' : 'primary'
  const zh = locale === 'zh-CN'
  const hasConfirmed = state?.confirmation !== undefined
  const hasDraftActivity = hasRevisionDraft
    || composerDraft.value !== null
    || originalIntent.value !== null
    || privateDraft.failed
    || composerDraft.failed
    || preferences.failed
  const isRevising = hasConfirmed && !readOnly && hasDraftActivity
  const confirmedPackEntries = hasRevisionDraft ? [] : state?.confirmation?.entries ?? []
  const hasPackDiagnosis = (name: string) => {
    return currentEntriesRef.current.some(entry => diagnosisNameMatches(name, catalogById.get(entry.catalogItemId)?.nameZh ?? entryDisplay(entry).display))
      || confirmedPackEntries.some(entry => diagnosisNameMatches(name, catalogById.get(entry.catalogItemId)?.nameZh ?? entry.display))
  }
  const savePackDiagnosis = (name: string, selection: DiagnosisCatalogSelection) => {
    if (hasPackDiagnosis(name) || confirmedPackEntries.some(entry => entry.catalogItemId === selection.catalogItemId)
      || currentEntriesRef.current.some(entry => entry.catalogItemId === selection.catalogItemId)) return
    const count = currentEntriesRef.current.length || confirmedPackEntries.length
    if (pending || readOnly || count >= 8 || (hasConfirmed && !editConfirmedEntries())) {
      throw new Error(zh ? '无法加入待确认诊断，请检查草稿状态和条数后重试。' : 'Check the draft state and limit before adding the diagnosis.')
    }
    const role = currentEntriesRef.current.some(entry => entry.role === 'primary') ? 'secondary' : 'primary'
    if (!addEntry(selection, role, '', 'unconfirmed')) {
      throw new Error(zh ? '无法保存诊断草稿，请重试。' : 'Could not save the diagnosis draft. Try again.')
    }
    dismissDraftItem(selection.catalogItemId)
  }
  const savePackDiagnosisRef = useRef(savePackDiagnosis)
  savePackDiagnosisRef.current = savePackDiagnosis
  const addPackDiagnosis = async (name: string) => {
    if (pending || readOnly || hasPackDiagnosis(name)) return
    const local = catalog.filter(item => diagnosisNameMatches(name, item.nameZh))
    const ambiguous = zh ? '诊断目录没有唯一匹配，请从诊断目录选择。' : 'Choose a diagnosis from the catalog to resolve the match.'
    if (local.length > 1) throw new Error(ambiguous)
    let selection: DiagnosisCatalogSelection
    if (local.length === 1) {
      const item = local[0]!
      selection = { catalogItemId: item.id, code: item.code, display: zh ? item.nameZh : item.nameEn }
    } else {
      const query = name.normalize('NFKC').replace(/\s*\([A-Z][A-Z0-9-]*\)$/, '').trim()
      const results = await searchReferenceDiagnoses(query)
      if (activeDraftScope.current !== draftScope) return
      const exact = results.items.filter(item => item.status === 'active' && diagnosisNameMatches(name, item.display))
      if (exact.length !== 1) throw new Error(ambiguous)
      const item = exact[0]!
      selection = { catalogItemId: item.id, code: item.code, display: item.display, referenceConcept: diagnosisReferenceSnapshot(item) }
    }
    savePackDiagnosisRef.current(name, selection)
  }
  const openAddComposer = () => {
    if (hasConfirmed && !editConfirmedEntries()) return
    setComposerEditIndex(undefined)
    setValidationFocus(undefined)
    setComposerOpen(true)
  }
  const addDiagnosisButton = (
    <Button data-agent-catalog-trigger="diagnosis" disabled={pending || (hasConfirmed && !isRevising ? displayedEntries.length : entries.length) >= 8}
      onClick={openAddComposer} size="sm" type="button" variant="outline">
      <PlusIcon data-icon="inline-start" />{messages.addDiagnosis}
    </Button>
  )
  const discardOrReturnButton = isRevising && entries.length === 0 && composerDraft.value === null && state?.draft === undefined && !privateDraft.failed && !composerDraft.failed && !preferences.failed ? (
    <Button disabled={operationPending || recoveryPending} onClick={clearPrivateDraft} size="sm" type="button" variant="ghost">
      {zh ? '返回当前诊断' : 'Back to current diagnoses'}
    </Button>
  ) : (entries.length === 0 && composerDraft.value === null && !privateDraft.failed && !composerDraft.failed && !preferences.failed ? null : (
    <Button disabled={operationPending || recoveryPending} onClick={() => setClearDraftOpen(true)} size="sm" type="button" variant="ghost">
      {isRevising ? (zh ? '放弃修改' : 'Discard changes') : (zh ? '清空手动草稿' : 'Discard manual draft')}
    </Button>
  ))
  const draftAlerts = (
    <>
      {!privateDraft.failed && !composerDraft.failed && !preferences.failed ? null : <Alert variant="destructive"><CircleAlertIcon /><AlertTitle>{zh ? '诊断草稿无法读取或保存，请确认清空草稿后再试。' : 'The diagnosis draft could not be read or saved. Confirm discarding it before continuing.'}</AlertTitle></Alert>}
      {!readOnly && entries.length > 0 && primaryCount !== 1 ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{messages.diagnosisPrimaryRequiredDescription}</AlertTitle>
        </Alert>
      ) : null}
      {pendingEditError === undefined ? null : <p className="text-sm text-destructive" role="alert">{pendingEditError}</p>}
    </>
  )
  const composerDialog = (
    <DoctorDraftEditorScope id={composerEditIndex === undefined ? undefined : entries[composerEditIndex]?.catalogItemId} open={composerOpen}>{commit => <DiagnosisComposerDialog
      atCapacity={entries.length >= 8}
      defaultRole={composerDefaultRole}
      disabled={pending}
      draftScope={draftScope}
      excludedIds={composerEditIndex === undefined
        ? usedCatalogItemIds
        : new Set(entries.filter((_, entryIndex) => entryIndex !== composerEditIndex).map(line => line.catalogItemId))}
      localCatalog={catalog}
      locale={locale}
      onConfirm={(selection, role, note, verificationStatus) => {
        const previous = composerEditIndex === undefined ? undefined : entries[composerEditIndex]
        const accepted = composerEditIndex === undefined ? addEntry(selection, role, note, verificationStatus) : applyEntryEdit(composerEditIndex, selection, role, note, verificationStatus)
        if (!accepted) return false
        commit()
        if (previous?.catalogItemId !== selection.catalogItemId) dismissDraftItem(selection.catalogItemId)
        return true
      }}
      pendingItems={<section aria-label={zh ? '本次待确认诊断' : 'Pending diagnoses'} className="flex flex-col gap-2 border-b p-4">
        <p className="text-sm font-medium">{zh ? `待确认 ${entries.length} 项 · 最多 8 项` : `${entries.length} pending · Up to 8`}</p>
        {pendingEditError === undefined ? null : <p className="text-sm text-destructive" role="alert">{pendingEditError}</p>}
        {entries.length === 0 && composerDraft.value === null ? null : <Button className="self-start" disabled={operationPending || recoveryPending} onClick={() => setClearDraftOpen(true)} size="sm" type="button" variant="ghost">{zh ? '清空手动草稿' : 'Discard manual draft'}</Button>}
        {entries.map((entry, index) => <div className="flex min-w-0 items-start justify-between gap-2 text-sm" key={entry.key}>
          <div className="min-w-0"><Button aria-label={`${zh ? '编辑待确认诊断' : 'Edit pending diagnosis'} ${entryDisplay(entry).display}`} className="h-auto whitespace-normal text-left" disabled={pending} onClick={() => { setComposerEditIndex(index); setValidationFocus(undefined) }} type="button" variant="ghost">{entryDisplay(entry).display} · {entry.role === 'primary' ? messages.primaryDiagnosis : messages.secondaryDiagnosis}</Button><DiagnosisVerificationBadge locale={locale} status={entry.verificationStatus} /><p className="break-words text-xs text-muted-foreground">{entry.note}</p>{pendingEditorKeys.has(entry.key) ? <Badge variant="warning">{zh ? '未保存' : 'Unsaved'}</Badge> : null}</div>
          <Button aria-label={`${zh ? '移除待确认诊断' : 'Remove pending diagnosis'} ${entryDisplay(entry).display}`} disabled={pending} onClick={() => { if (removeEntry(index)) setComposerEditIndex(undefined) }} type="button" variant="ghost">{zh ? '移除' : 'Remove'}</Button>
        </div>)}
      </section>}
      onOpenChange={setComposerOpen}
      open={composerOpen}
      search={referenceSearch}
      target={composerTarget}
      validationFocus={validationFocus}
    />}</DoctorDraftEditorScope>
  )
  const renderDiagnosisDetails = (value: PreparationDraft) => {
    if (value.kind !== 'diagnosis') return null
    const matched = entries.find(entry => entry.catalogItemId === value.catalogItemId)
    const local = catalogById.get(value.catalogItemId)
    const code = matched !== undefined
      ? entryDisplay(matched).code
      : value.referenceConcept?.code ?? local?.code
    const note = matched !== undefined ? matched.note.trim() : (value.note ?? '').trim()
    const unsaved = matched !== undefined && pendingEditorKeys.has(matched.key)
    if (!code && !note && !unsaved) return null
    return (
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        {code ? <span className="font-mono">{code}</span> : null}
        {note ? <span className="break-words">{code ? `· ${note}` : note}</span> : null}
        {unsaved ? <Badge variant="warning">{zh ? '未保存' : 'Unsaved'}</Badge> : null}
      </div>
    )
  }
  const footerStatus = readOnly || (saveStatus === '' && retrySave === null) ? null : (
    <div className="flex flex-wrap items-center gap-2">
      {saveStatus === '' ? null : <p aria-live="polite" className="text-xs text-muted-foreground">{saveStatus}</p>}
      {retrySave}
    </div>
  )

  if (readOnly && state?.confirmation === undefined) {
    return (
      <section aria-labelledby="diagnosis-heading" className="flex flex-col gap-3" id={elementId} tabIndex={-1}>
        <h3 className="text-sm font-semibold" id="diagnosis-heading">{messages.diagnosisRecord}</h3>
      </section>
    )
  }

  return (
    <section aria-labelledby="diagnosis-heading" className="flex flex-col gap-4" id={elementId} tabIndex={-1}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold" id="diagnosis-heading">{messages.diagnosisRecord}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{isRevising && state?.confirmation !== undefined
            ? (zh
              ? `正在修订版本 ${state.confirmation.revisionNumber} · 记录后生成新版本并保留修改历史`
              : `Revising revision ${state.confirmation.revisionNumber} · Recording saves a new revision while preserving history`)
            : displayedEntries.length === 0
              ? (zh ? '搜索疾病目录，填写本次就诊的主次诊断' : 'Search the disease catalog and record the encounter diagnoses')
              : (zh
                ? `共 ${displayedEntries.length} 条诊断 · ${displayedEntries.filter(entry => entry.role === 'primary').length} 条主诊断`
                : `${displayedEntries.length} diagnoses · ${displayedEntries.filter(entry => entry.role === 'primary').length} primary`)}</p>
        </div>
        {state?.confirmation === undefined ? null : <DiagnosisHistory confirmation={state.confirmation} history={state.history} locale={locale} />}
      </div>

      {hasConfirmed && !isRevising && state?.confirmation !== undefined ? (
        <section aria-label={zh ? '诊断列表' : 'Diagnosis list'}
          className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
                <CheckCircleIcon aria-hidden="true" className="size-4 shrink-0 text-success" />
                <span className="min-w-0">{messages.diagnosisConfirmed} · {zh
                  ? `当前版本 ${state.confirmation.revisionNumber}`
                  : `Revision ${state.confirmation.revisionNumber}`}</span>
              </p>
              {readOnly ? null : (
                <section aria-label={zh ? '填写诊断' : 'Enter diagnosis'} className="flex flex-wrap items-center gap-2">
                  {addDiagnosisButton}
                  <Button disabled={pending} onClick={editConfirmedEntries}
                    size="sm" type="button" variant="outline">
                    <PencilIcon aria-hidden="true" data-icon="inline-start" />
                    {zh ? '修改当前诊断' : 'Edit current diagnoses'}
                  </Button>
                </section>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {readOnly ? `${messages.diagnosisConfirmedAt} · ${state.confirmation.confirmedAt}` : zh
                ? '本次就诊结束前仍可继续修改；点击「次诊断」标识可直接切换为主诊断并置顶至 1 号位，再次记录会保留上一版本。'
                : 'You can keep editing until the encounter ends; click a Secondary badge to promote it to #1 primary, and recording preserves the previous revision.'}
            </p>
          </div>
          {readOnly ? null : <DoctorRecordReviewNotice caseId={caseId}
            authoredAt={state.confirmation.confirmedAt} locale={locale} onReview={editConfirmedEntries} />}
            <div className="min-w-0 overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">#</TableHead>
                    <TableHead className="w-28">{messages.diagnosisCode}</TableHead>
                    <TableHead>{messages.diagnosisDisplay}</TableHead>
                    <TableHead className="w-24">{messages.diagnosisRole}</TableHead>
                    <TableHead className="w-28">{zh ? '诊断状态' : 'Diagnosis status'}</TableHead>
                    <TableHead>{messages.diagnosisNote}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {displayedEntries.map((entry, rowIndex) => {
                    const diagnosis = entryDisplay(entry)
                    const canPromoteConfirmed = !readOnly && entry.role === 'secondary' && entry.verificationStatus !== 'refuted'
                    return (
                      <TableRow key={entry.key}>
                        <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">{rowIndex + 1}</TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">{diagnosis.code}</TableCell>
                        <TableCell className="whitespace-normal break-words font-medium">
                          <span data-agent-diagnosis-entry="">{diagnosis.display}</span>
                        </TableCell>
                        <TableCell>
                          <DiagnosisRoleControl
                            canPromote={canPromoteConfirmed}
                            disabled={pending}
                            display={diagnosis.display}
                            locale={locale}
                            onPromote={() => promoteConfirmedToPrimary(entry.catalogItemId)}
                            primaryLabel={messages.primaryDiagnosis}
                            role={entry.role}
                            secondaryLabel={messages.secondaryDiagnosis}
                          />
                        </TableCell>
                        <TableCell><DiagnosisVerificationBadge locale={locale} status={entry.verificationStatus} /></TableCell>
                        <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                          {entry.note || (zh ? '未填写备注' : 'No note recorded')}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
        </section>
      ) : null}

      <DoctorRecommendationsPanel
        cardSubtitle={isRevising && state?.confirmation !== undefined
          ? (zh ? `基于版本 ${state.confirmation.revisionNumber} · 最多 8 条 · 当前 ${entries.length} 条` : `Based on revision ${state.confirmation.revisionNumber} · Up to 8 · ${entries.length} recorded`)
          : (zh ? `最多 8 条 · 当前 ${entries.length} 条` : `Up to 8 · ${entries.length} recorded`)}
        cardTitle={isRevising ? (zh ? '修订当前诊断' : 'Revise current diagnoses') : undefined}
        caseId={caseId}
        confirmLabel={isRevising ? (zh ? '确认修订诊断' : 'Confirm revised diagnoses') : undefined}
        confirmVariant="default"
        confirmationBlockedReason={pendingEditorChanges ? pendingEditorMessage : undefined}
        disableInlineDetails
        disabled={operationPending || privateDraft.failed || composerDraft.failed || preferences.failed}
        emptyMessage={isRevising
          ? (zh ? '已移除全部待修订诊断。请点击右上角「添加诊断」至少保留一条主诊断，或点击「放弃修改」返回当前生效诊断。' : 'All draft diagnoses were removed. Add at least one primary diagnosis, or discard changes to return.')
          : undefined}
        enabled={!readOnly}
        encounter={encounter}
        expectedDraftVersion={state?.draftVersion ?? 0}
        footerLeading={footerStatus}
        headerExtra={hasConfirmed && !isRevising ? null : <>
          {draftAlerts}
          <PendingEditorChangesNotice disabled={pending || readOnly} items={pendingEditors.map(({ entry }) => ({ id: entry.key, label: entryDisplay(entry).display }))}
            kind="diagnosis" locale={locale} onLocate={locatePendingEditor} onSave={savePendingEditors} />
        </>}
        hideCheckboxesWhenManualOnly={isRevising && originalIntent.value === null}
        hideDuplicateAdjustButton
        hideManualBadge
        hideWhenCompactSettled={hasConfirmed && !isRevising}
        inputRevision={recommendationRevision}
        issuedCatalogItemIds={new Set((state?.confirmation?.entries ?? []).filter(entry => !entries.some(line => line.catalogItemId === entry.catalogItemId)).map(entry => entry.catalogItemId))}
        itemDetails={renderDiagnosisDetails}
        kind="diagnosis"
        locale={locale}
        onPromotePrimaryDiagnosis={promoteToPrimary}
        manualControls={readOnly || (hasConfirmed && !isRevising) ? null : (
          <section aria-label={zh ? '填写诊断' : 'Enter diagnosis'} className="flex flex-wrap items-center gap-1.5">
            {discardOrReturnButton}
            {addDiagnosisButton}
          </section>
        )}
        manualItems={entries.map(entry => ({
          label: entryDisplay(entry).display,
          value: {
            source: 'manual',
            kind: 'diagnosis',
            catalogItemId: entry.catalogItemId,
            role: entry.role, verificationStatus: entry.verificationStatus,
            ...(entry.referenceConcept === undefined ? {} : { referenceConcept: entry.referenceConcept }),
            ...(entry.note.trim() ? { note: entry.note.trim() } : {}),
          },
        } satisfies ManualPreparedItem))}
        manualUnavailableReason={value => value.kind === 'diagnosis' ? unavailableDiagnosis(value.catalogItemId, value.referenceConcept) : undefined}
        onConfirmed={consumePreparedEntries}
        onManualChange={changePreparedEntry}
        onManualEdit={value => { if (value.kind !== 'diagnosis') return; const entry = entries.find(entry => entry.catalogItemId === value.catalogItemId); if (entry !== undefined) locatePendingEditor(entry.key) }}
        onManualRemove={removePreparedEntry}
        pack={pack}
        packDiagnosis={{ contains: hasPackDiagnosis, add: addPackDiagnosis }}
        resolveExistingDraft={state?.draft !== undefined}
        scope={recommendationScope}
        surface="card"
        unavailableReason={recommendationUnavailableReason}
      />

      {composerDialog}
      {readOnly ? null : saveError}
      {readOnly || actions.confirm.error === null ? null : (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{getWorkspaceErrorTitle(actions.confirm.error, messages, messages.operationFailed)}</AlertTitle>
          <AlertDescription>{getWorkspaceErrorMessage(actions.confirm.error, messages)}</AlertDescription>
        </Alert>
      )}
      <AlertDialog pending={false} onOpenChange={setClearDraftOpen} open={clearDraftOpen}>
        <AlertDialogContent><AlertDialogHeader>
          <AlertDialogTitle>{isRevising ? (zh ? '放弃本次诊断修改？' : 'Discard diagnosis revisions?') : (zh ? '丢弃诊断手动草稿？' : 'Discard the manual diagnosis draft?')}</AlertDialogTitle>
          <AlertDialogDescription>{zh ? '将丢弃本次就诊尚未记录的手动诊断及弹窗输入，当前诊断不受影响。' : 'Discard the unrecorded manual diagnoses and composer input for this encounter. Current diagnoses are retained.'}</AlertDialogDescription>
        </AlertDialogHeader>
          {clearDraftFailed ? <p role="alert">{zh ? '清空失败，草稿仍需核对，请重试。' : 'Discard failed. Review the remaining draft and retry.'}</p> : null}
          <AlertDialogFooter><AlertDialogCancel>{zh ? '保留草稿' : 'Keep draft'}</AlertDialogCancel>
            <AlertDialogAction disabled={operationPending || recoveryPending} onClick={event => {
              event.preventDefault()
              if (state?.draft === undefined) { clearPrivateDraft(); return }
              if (!privateDraft.save(previous => ({ ...previous, discard: {
                expectedDraftVersion: state.draftVersion, composerRevision,
                ...(state.confirmation === undefined ? {} : { confirmationId: state.confirmation.id }),
              } }))) { setClearDraftFailed(true); return }
              setDiscardPending(true)
              actions.save.onSubmit([], { onSuccess: clearPrivateDraft, onError: () => {
                setDiscardPending(false); setClearDraftFailed(true)
              } })
            }}>{zh ? '确认丢弃' : 'Discard draft'}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
