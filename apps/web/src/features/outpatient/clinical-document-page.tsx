import { Popover, PopoverContent, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { RecordEditing, RecordSuggestionRow } from './record-suggestion-row.tsx'
import { noteDraftMode, RecordDraftField } from './record-draft-field.tsx'
import { ClinicalDocumentPaper } from './clinical-document-paper.tsx'
import { pendingReportSources } from '@clinmesh/contracts/clinical-proposal'
import { reportReviewDecision, ReportSuggestion, safeReports } from './report-draft-feedback.tsx'
import { useAmbientRecordControls } from './consultation-record.tsx'
import { AdvicePortal } from '../../shell/advice-slot.tsx'
import { ClinicalAdvice } from './clinical-advice.tsx'
import { ApiClientError } from '../../shell/api-client.ts'
import type {
  ChangesetAgentDraftEntry,
  ChangesetSignPreviewGroupResult,
  ClinicalChangesetGroupView,
  ClinicalChangesetSignPreviewResult,
  ClinicianFieldEditOperation,
  ReportChoice,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalDocumentContent, ClinicalHistoryRequirements, DoctorCaseDetail } from '@clinmesh/contracts/his'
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
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Switch } from '@clinmesh/ui/components/switch'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  CheckIcon,
  EllipsisIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  ClipboardPenIcon,
  FileSignatureIcon,
  PlusIcon,
  RefreshCwIcon,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  CLINICAL_DOCUMENT_TO_NOTE_FIELD,
  rejectedStaleDraftId,
  PhysicalExamMeasurementsDraftList,
  clinicalDocumentFieldToChangesetPath,
  extractPhysicalExamMeasurementDrafts,
  filterSafeAgentDrafts,
  countSafeUnadoptedDraftsInGroup,
  findOpenDraftGroup,
  hasAdoptedGroupContent,
  resolveScalarFieldDraftState,
  type ClinicalChangesetController,
} from '../clinical-proposal/index.ts'
import { createWorkingClinicalDocument } from './clinical-document-content.ts'
import { ClinicalDocumentUpdateControl, type ClinicalDocumentUpdates } from './clinical-document-updates.tsx'
import { ClinicalVisitKindControl, type ClinicalVisitKindAction } from './clinical-visit-kind-control.tsx'
import { DoctorDraftField as Field } from './doctor-draft-fields.tsx'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'

function ErrorAlert({ message, title }: { message: string; title: string }): React.JSX.Element {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

export interface ClinicalDocumentSignPreview {
  expiresAt?: string
  commitToken: string
  document: { content: ClinicalDocumentContent }
  previewId: string
}

export interface ClinicalDocumentRevisionInput {
  caseId: string
  compositionId: string
  compositionVersion: string
  document: ClinicalDocumentContent
  encounterId: string
  encounterVersion: string
  reason: string
}

export interface ClinicalDocumentPageActions {
  confirmVisitKind?: ClinicalVisitKindAction
  cancelSign?: { error: Error | null; pending: boolean; onSubmit: (previewId: string) => void }
  save?: {
    error: Error | null
    hasUnsavedChanges?: boolean
    onSubmit: (document: ClinicalDocumentContent) => void
    pending: boolean
    success: boolean
  }
  prepareSign: {
    data: ClinicalDocumentSignPreview | undefined
    error: Error | null
    onReset: () => void
    onSubmit: (document: ClinicalDocumentContent) => void
    pending: boolean
  }
  revise: {
    error: Error | null
    onSubmit: (input: ClinicalDocumentRevisionInput) => void
    pending: boolean
    success: boolean
  }
  sign: {
    error: Error | null
    onSubmit: (preview: ClinicalDocumentSignPreview) => void
    pending: boolean
    success: boolean
  }
}

const ALL_DOCUMENT_FIELDS: ReadonlyArray<keyof ClinicalDocumentContent> = [
  'chiefComplaint',
  'historyOfPresentIllness',
  'priorMedicalHistory',
  'allergyHistory',
  'familyHistory',
  'menstrualHistory',
  'obstetricHistory',
  'physicalExamination',
  'auxiliaryExamination',
  'assessment',
  'disposition',
  'followUp',
]

const EDIT_DEBOUNCE_MS = 250

function fieldSnapshot(group: ClinicalChangesetGroupView | undefined, field: keyof ClinicalDocumentContent) {
  const path = clinicalDocumentFieldToChangesetPath(field)
  return JSON.stringify([
    group?.payload[CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]],
    group?.fieldOrigins?.[path],
    group?.lockedFieldPaths.includes(path) ?? false,
    group?.agentDrafts.filter(draft => draft.fieldPath === path) ?? [],
    field === 'auxiliaryExamination' ? group?.reportSummary : undefined,
  ])
}

interface PendingFieldEdit {
  readonly baseGroup: ClinicalChangesetGroupView | undefined
  readonly revision: number
  readonly sequence: number
  readonly value: string
  readonly adoptedFromDraftId?: string | undefined
  readonly confirmStale?: true | undefined
}

interface LocalFieldEdit extends PendingFieldEdit {
  readonly savedRevision?: number
}

export interface VisibleChiefComplaintState {
  readonly value: string
  readonly pendingReview: boolean
}

export function resolveVisibleClinicalNoteChiefComplaint(input: {
  readonly detail: DoctorCaseDetail
  readonly noteGroup: ClinicalChangesetGroupView | undefined
  readonly workingDocument: ClinicalDocumentContent
  readonly localValue?: string | undefined
  readonly previewGroup?: ChangesetSignPreviewGroupResult | undefined
}): VisibleChiefComplaintState {
  const signedDocuments = (input.detail.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)
  const latestSignedDocument = signedDocuments[0]
  const baseDocument = latestSignedDocument?.content ?? createWorkingClinicalDocument(input.detail)
  const serverValue = input.noteGroup !== undefined && typeof input.noteGroup.payload.chiefComplaint === 'string'
    ? input.noteGroup.payload.chiefComplaint
    : undefined
  const baseline = input.workingDocument.chiefComplaint ?? baseDocument.chiefComplaint ?? ''
  const triagePrefill = latestSignedDocument === undefined
    && input.detail.clinicalDocument?.draft === undefined
    && baseline === baseDocument.chiefComplaint
  const fieldPath = clinicalDocumentFieldToChangesetPath('chiefComplaint')
  const resolution = resolveScalarFieldDraftState({
    group: input.noteGroup,
    fieldPath,
    doctorHasWritten: serverValue !== undefined || input.localValue !== undefined || (!triagePrefill && baseline.trim() !== ''),
    previewGroup: input.previewGroup,
  })
  if (input.localValue !== undefined) {
    return { value: input.localValue, pendingReview: false }
  }
  if (serverValue !== undefined) {
    return { value: serverValue, pendingReview: false }
  }
  if (resolution.mode === 'fill') {
    return { value: resolution.draftValue, pendingReview: true }
  }
  return { value: baseline, pendingReview: false }
}

export function ClinicalDocumentPage(props: Parameters<typeof ClinicalDocumentPageContent>[0]) {
  return <ClinicalDocumentPageContent key={props.detail.caseId} {...props} />
}

function ClinicalDocumentPageContent({
  actions,
  advice,
  allowRevision,
  changesetController: propChangesetController,
  demoPresetNoiseReduction = false,
  detail,
  updates,
  elementId,
  locale,
  messages,
  onDocumentChange,
  onVisibleChiefComplaintChange,
  previewResult: propPreviewResult,
  workingDocument,
  defaultRevisionOpen = true,
  formalCorrectionMode = false,
  openRevisionRequest = 0,
}: {
  actions: ClinicalDocumentPageActions
  advice?: { scope: string; revision: string } | undefined
  allowRevision: boolean
  changesetController?: ClinicalChangesetController | undefined
  demoPresetNoiseReduction?: boolean | undefined
  detail: DoctorCaseDetail
  updates?: ClinicalDocumentUpdates | undefined
  elementId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onDocumentChange: (document: ClinicalDocumentContent) => void
  onVisibleChiefComplaintChange?: ((next: VisibleChiefComplaintState) => void) | undefined
  previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  workingDocument: ClinicalDocumentContent
  hideInlineActions?: boolean | undefined
  defaultRevisionOpen?: boolean | undefined
  formalCorrectionMode?: boolean | undefined
  openRevisionRequest?: number | undefined
}): React.JSX.Element | null {
  const changesetContext = useOutpatientChangeset()
  const controller = propChangesetController ?? changesetContext?.controller
  const previewResult = propPreviewResult ?? changesetContext?.previewResult ?? null
  const clinicalProposalEnabled = changesetContext?.clinicalProposalEnabled ?? (controller !== undefined)

  const signedDocuments = (detail.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)
  const latestSignedDocument = signedDocuments[0]
  const isInProgress = detail.encounter.status === 'in-progress'
  const readOnly = !isInProgress || !clinicalProposalEnabled || controller === undefined

  const noteGroup: ClinicalChangesetGroupView | undefined = isInProgress
    ? findOpenDraftGroup(controller?.changeset, 'clinical-note')
    : undefined
  const previewGroup: ChangesetSignPreviewGroupResult | undefined = noteGroup === undefined || previewResult === null
    ? undefined
    : previewResult.groups.find(group => group.groupId === noteGroup.groupId)

  const latestTurnId = noteGroup && filterSafeAgentDrafts('clinical-note', noteGroup.agentDrafts)
    .toSorted((a, b) => Date.parse(a.proposedAt) - Date.parse(b.proposedAt)).at(-1)?.turnId
  const [editing, trackEditing] = useState(0)
  const measurementDrafts = useMemo(() => extractPhysicalExamMeasurementDrafts(noteGroup), [noteGroup])
  const hasAdoptedNoteContent = noteGroup !== undefined && hasAdoptedGroupContent('clinical-note', noteGroup.payload)

  const [localEdits, setLocalEdits] = useState<Partial<Record<keyof ClinicalDocumentContent, LocalFieldEdit>>>({})
  const [editError, setEditError] = useState<Error | null>(null)
  const pendingEditsRef = useRef<Map<keyof ClinicalDocumentContent, PendingFieldEdit>>(new Map())
  const latestEditsRef = useRef(new Map<keyof ClinicalDocumentContent, PendingFieldEdit>())
  const editSequenceRef = useRef(0)
  const saveErrorRef = useRef<Error | null>(null)
  const conflictErrorRef = useRef<ApiClientError | null>(null)
  const debounceTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    const observedRevision = controller?.changeset?.rev
    if (observedRevision === undefined) return
    const acknowledgedFields = ALL_DOCUMENT_FIELDS.filter(field => {
      const entry = localEdits[field]
      return entry?.savedRevision !== undefined && entry.savedRevision <= observedRevision
    })
    if (acknowledgedFields.length === 0) return
    for (const field of acknowledgedFields) {
      if (latestEditsRef.current.get(field)?.sequence === localEdits[field]?.sequence) {
        latestEditsRef.current.delete(field)
      }
    }
    setLocalEdits(previous => {
      const next = { ...previous }
      for (const field of acknowledgedFields) {
        if (next[field] === localEdits[field]) delete next[field]
      }
      return next
    })
  }, [controller?.changeset?.rev, localEdits])

  const baseDocument = useMemo(
    () => latestSignedDocument?.content ?? createWorkingClinicalDocument(detail),
    [detail, latestSignedDocument],
  )

  const { mergedDocument, resolutions } = useMemo(() => {
    const resolutions = new Map<keyof ClinicalDocumentContent, ReturnType<typeof resolveScalarFieldDraftState>>()
    const next: ClinicalDocumentContent = { ...baseDocument }
    for (const field of ALL_DOCUMENT_FIELDS) {
      const payloadKey = CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]
      const serverValue = noteGroup !== undefined && typeof noteGroup.payload[payloadKey] === 'string'
        ? noteGroup.payload[payloadKey]
        : undefined
      const localValue = localEdits[field]?.value
      const baseline = workingDocument[field] ?? baseDocument[field] ?? ''
      const triagePrefill = (field === 'chiefComplaint' || field === 'historyOfPresentIllness' || field === 'auxiliaryExamination'
        || (field === 'priorMedicalHistory' && !detail.priorFacts.length
          && noteGroup?.agentDrafts.filter(draft => draft.fieldPath === 'clinicalNote.pastHistory').at(-1)?.turnId.startsWith('ambient-trigger:')))
        && latestSignedDocument === undefined && detail.clinicalDocument?.draft === undefined
        && baseline === baseDocument[field]
      const fieldPath = clinicalDocumentFieldToChangesetPath(field)
      const resolution = resolveScalarFieldDraftState({
        group: noteGroup,
        fieldPath,
        doctorHasWritten: serverValue !== undefined || localValue !== undefined || (!triagePrefill && baseline.trim() !== ''),
        previewGroup,
      })
      resolutions.set(field, resolution)
      if (localValue !== undefined) {
        next[field] = localValue
      } else if (serverValue !== undefined) {
        next[field] = serverValue
      } else if (resolution.mode === 'fill') {
        next[field] = resolution.draftValue
      } else {
        next[field] = baseline
      }
    }
    return { mergedDocument: next, resolutions }
  }, [baseDocument, detail.clinicalDocument?.draft, latestSignedDocument, localEdits, noteGroup, previewGroup, workingDocument])

  const visibleChiefComplaint = mergedDocument.chiefComplaint
  const visibleChiefComplaintPending = resolutions.get('chiefComplaint')?.mode === 'fill'
  useEffect(() => {
    onVisibleChiefComplaintChange?.({
      value: visibleChiefComplaint,
      pendingReview: visibleChiefComplaintPending,
    })
  }, [onVisibleChiefComplaintChange, visibleChiefComplaint, visibleChiefComplaintPending])

  const latestMergedRef = useRef(mergedDocument)
  const latestNoteGroupRef = useRef(noteGroup)
  latestNoteGroupRef.current = noteGroup
  const latestBaseRef = useRef(baseDocument)
  latestBaseRef.current = baseDocument
  const latestSignedRef = useRef(latestSignedDocument)
  latestSignedRef.current = latestSignedDocument

  const flushEdits = useCallback(async (includeInitialBaselineDefaults: boolean, confirmConflictRetry = false): Promise<void> => {
    if (saveErrorRef.current !== null && !confirmConflictRetry) throw saveErrorRef.current
    if (confirmConflictRetry) {
      conflictErrorRef.current = null
      saveErrorRef.current = null
    }
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = undefined
    }
    if (controller === undefined || readOnly) return

    const snapshot = new Map(pendingEditsRef.current)
    pendingEditsRef.current.clear()

    const operations: ClinicianFieldEditOperation[] = []
    const flushedFields = new Set<keyof ClinicalDocumentContent>()

    for (const [field, entry] of snapshot.entries()) {
      const fieldPath = clinicalDocumentFieldToChangesetPath(field)
      flushedFields.add(field)
      if (entry.value.trim().length === 0) {
        if (latestSignedRef.current !== undefined) {
          operations.push({ kind: 'set', fieldPath, value: '' })
        } else {
          operations.push({ kind: 'clear', fieldPath })
        }
      } else {
        operations.push({
          kind: 'set',
          fieldPath,
          value: entry.value,
          ...(entry.confirmStale ? { confirmStale: true } : {}),
          ...(entry.adoptedFromDraftId === undefined ? {} : { adoptedFromDraftId: entry.adoptedFromDraftId }),
        })
      }
    }

    // 首次签署病历前，将页面中已预填但医生未手改的分诊字段（如主诉、既往史、生命体征）一并补齐进变更组，避免漏填阻断签署
    const currentGroup = latestNoteGroupRef.current
    const groupWillHaveContent = operations.length > 0
      || (currentGroup !== undefined && hasAdoptedGroupContent('clinical-note', currentGroup.payload))
    if (includeInitialBaselineDefaults && latestSignedRef.current === undefined && groupWillHaveContent) {
      const currentMerged = latestMergedRef.current
      for (const field of ALL_DOCUMENT_FIELDS) {
        if (flushedFields.has(field)) continue
        const payloadKey = CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]
        if (currentGroup !== undefined && typeof currentGroup.payload[payloadKey] === 'string') continue
        const fieldPath = clinicalDocumentFieldToChangesetPath(field)
        const hasPendingAgentFill = currentGroup !== undefined
          && filterSafeAgentDrafts('clinical-note', currentGroup.agentDrafts)
            .some(draft => draft.fieldPath === fieldPath && draft.kind === 'fill')
        if (hasPendingAgentFill) continue
        const baselineVal = (currentMerged[field] ?? latestBaseRef.current[field] ?? '').trim()
        if (baselineVal.length > 0) {
          operations.push({ kind: 'set', fieldPath, value: currentMerged[field] ?? latestBaseRef.current[field] ?? '' })
        }
      }
    }

    if (operations.length === 0) return

    setEditError(null)
    try {
      const saved = await controller.enqueueEdit([
        {
          groupKind: 'clinical-note',
          ...(currentGroup ? { groupId: currentGroup.groupId } : {}),
          action: 'patch',
          operations,
        },
      ], {
        automatic: !confirmConflictRetry,
        canRebase: fresh => {
          if (confirmConflictRetry || !snapshot.size || snapshot.size !== operations.length) return false
          const group = findOpenDraftGroup(fresh, 'clinical-note')
          if (!group || (currentGroup && group.groupId !== currentGroup.groupId)) return false
          return [...snapshot].every(([field, entry]) => !entry.adoptedFromDraftId && !entry.confirmStale
            && (!entry.baseGroup || group.groupId === entry.baseGroup.groupId)
            && fieldSnapshot(entry.baseGroup, field) === fieldSnapshot(group, field))
        },
        expectedRev: confirmConflictRetry || snapshot.size === 0 ? controller.changeset?.rev ?? 0 : Math.min(...Array.from(snapshot.values(), entry => entry.revision)),
      })
      latestNoteGroupRef.current = findOpenDraftGroup(saved, 'clinical-note')
      setLocalEdits((prev) => {
        const next = { ...prev }
        let changed = false
        for (const [field, entry] of snapshot) {
          if (next[field]?.sequence === entry.sequence) {
            next[field] = { ...entry, savedRevision: saved.rev }
            changed = true
          }
        }
        return changed ? next : prev
      })
    } catch (error) {
      // 保存失败时将尚未被更新的待提交字段放回队列，确保失焦或重试不会丢弃未落库输入
      for (const [field, entry] of snapshot.entries()) {
        if (latestEditsRef.current.get(field)?.sequence === entry.sequence && !pendingEditsRef.current.has(field)) {
          pendingEditsRef.current.set(field, entry)
        }
      }
      saveErrorRef.current = error instanceof Error ? error : new Error(messages.serviceErrorDescription)
      if (error instanceof ApiClientError && error.status === 409) conflictErrorRef.current = error
      setEditError(saveErrorRef.current)
      throw error
    }
  }, [controller, messages, readOnly])

  useEffect(() => {
    if (controller === undefined || readOnly) return
    return controller.registerBeforeSignFlush(async () => {
      if (editing) throw new Error(locale === 'zh-CN' ? '请先保存或取消建议修改' : 'Finish editing suggestions first')
      await flushEdits(true)
    })
  }, [controller, flushEdits, readOnly, editing, locale])

  useEffect(() => () => {
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = undefined
    }
  }, [])

  const scheduleDebouncedFlush = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current)
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = undefined
      void flushEdits(false).catch(() => {})
    }, EDIT_DEBOUNCE_MS)
  }, [flushEdits])

  const handleFieldChange = useCallback((
    field: keyof ClinicalDocumentContent,
    nextValue: string,
    adoptedFromDraftId?: string,
  ) => {
    onDocumentChange({ ...workingDocument, [field]: nextValue })
    const existingPending = latestEditsRef.current.get(field)
    const entry: PendingFieldEdit = {
      baseGroup: existingPending ? existingPending.baseGroup : latestNoteGroupRef.current,
      revision: existingPending?.revision ?? controller?.changeset?.rev ?? 0,
      sequence: ++editSequenceRef.current,
      value: nextValue,
      adoptedFromDraftId: nextValue.trim() === '' ? undefined : adoptedFromDraftId ?? existingPending?.adoptedFromDraftId,
    }
    setLocalEdits(prev => ({ ...prev, [field]: entry }))
    pendingEditsRef.current.set(field, entry)
    latestEditsRef.current.set(field, entry)

    // 若为直接修改助手草稿（视同采纳并锁定）或首次创建病历变更组，立即落库以即时消除淡色并亮起签批栏
    if (adoptedFromDraftId !== undefined || latestNoteGroupRef.current === undefined) {
      void flushEdits(false).catch(() => {})
    } else {
      scheduleDebouncedFlush()
    }
  }, [controller, flushEdits, onDocumentChange, scheduleDebouncedFlush, workingDocument])

  const ambient = useAmbientRecordControls(detail.caseId, {
    enabled: !readOnly && !!detail.consultation,
    zh: locale === 'zh-CN',
  })
  latestMergedRef.current = mergedDocument
  const handleFieldBlur = useCallback(() => {
    if (pendingEditsRef.current.size > 0) {
      void flushEdits(false).catch(() => {})
    }
  }, [flushEdits])

  const handleAdoptFill = useCallback((draft: ChangesetAgentDraftEntry, confirmStale: boolean) => {
    if (controller === undefined || noteGroup === undefined) return
    controller.adoptMutation.mutate({
      scope: 'entry',
      groupId: noteGroup.groupId,
      draftId: draft.draftId,
      ...(confirmStale ? { confirmStale: true } : {}),
    })
  }, [controller, noteGroup])

  const handleDismissDraft = useCallback((draftId: string) => {
    if (controller === undefined || noteGroup === undefined) return
    controller.dismissDraft(noteGroup.groupId, draftId)
  }, [controller, noteGroup])

  const handleApplySuggestion = useCallback((
    field: keyof ClinicalDocumentContent,
    draft: ChangesetAgentDraftEntry,
    nextValue: string,
    confirmStale?: true,
  ) => {
    onDocumentChange({ ...workingDocument, [field]: nextValue })
    const entry: PendingFieldEdit = {
      baseGroup: latestNoteGroupRef.current,
      revision: controller?.changeset?.rev ?? 0,
      sequence: ++editSequenceRef.current,
      value: nextValue,
      adoptedFromDraftId: draft.draftId,
      confirmStale,
    }
    setLocalEdits(prev => ({ ...prev, [field]: entry }))
    pendingEditsRef.current.set(field, entry)
    latestEditsRef.current.set(field, entry)
    const retry = confirmStale === true && pendingEditsRef.current.size === 1
      && conflictErrorRef.current?.code === 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED'
    void flushEdits(false, retry).catch(() => {})
  }, [controller, flushEdits, onDocumentChange, workingDocument])

  const pendingDrafts: ClinicianFieldEditOperation[] = []
  const reportSummary = readOnly ? undefined : noteGroup?.reportSummary
  let conflictCount = 0
  let reviewCount = reportSummary?.status === 'stale' ? 0 : reportSummary?.reviewFields?.length ?? 0
  for (const [field, resolution] of resolutions) {
    if (resolution.mode === 'none' || localEdits[field]?.adoptedFromDraftId === resolution.draft.draftId) continue
    const mode = noteDraftMode(resolution, mergedDocument[field] ?? '', localEdits[field] ? undefined : noteGroup)
    if (!resolution.draft.turnId.startsWith('ambient-trigger:') && !resolution.draft.ambientSource
      && noteGroup?.agentDrafts.some(other => other.fieldPath === resolution.draft.fieldPath && !other.ambientSource
        && other.proposedByActorId === resolution.draft.proposedByActorId && other.turnId.startsWith('ambient-trigger:'))) reviewCount++
    if (mode === 'conflict') conflictCount++
    else if (!mode) reviewCount++
    else if ((field !== 'assessment' && field !== 'disposition') || !reportSummary?.reviewFields?.includes(field)) pendingDrafts.push({
      kind: 'set', fieldPath: resolution.draft.fieldPath, value: resolution.draft.value, adoptedFromDraftId: resolution.draft.draftId,
    })
  }
  const cursor = useRef({ review: 0, conflict: 0 })
  function jump(state: 'review' | 'conflict') {
    const rows = root.current?.querySelectorAll<HTMLElement>('[data-record-decision="' + state + '"]')
    if (!rows?.length) return
    const row = rows[cursor.current[state]++ % rows.length]!
    row.focus({ preventScroll: true })
    row.scrollIntoView?.({ block: 'center' })
  }
  const [showSources, setShowSources] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const auxiliary = noteGroup?.payload.auxiliaryExamination
  const reportValue = localEdits.auxiliaryExamination?.value ?? (typeof auxiliary === 'string' ? auxiliary : reportSummary?.previous ?? '')
  const proposed = pendingDrafts.find(op => op.fieldPath === 'clinicalNote.auxiliaryExamination')
  const batchValue = proposed?.kind === 'set' ? String(proposed.value) : reportValue
  const reports = safeReports(reportSummary, batchValue)
  reviewCount += reportSummary?.status === 'stale' ? reportSummary.sources.length
    : pendingReportSources(reportSummary, batchValue).length - reports.length
  const count = reports.length + pendingDrafts.length
  const adopt = async (reportChoices: ReportChoice[], operations: ClinicianFieldEditOperation[] = []) => {
    if (!controller || !noteGroup) return
    setConfirming(true)
    try {
      await controller.enqueueEdit([{ groupKind: 'clinical-note', groupId: noteGroup.groupId, action: 'patch',
        ...(operations.length && { operations }), ...(reportChoices.length && { reportChoices }) }],
        { expectedRev: controller.changeset?.rev ?? 0 })
    } catch (error) {
      setEditError(error instanceof Error ? error : new Error(String(error)))
    } finally {
      setConfirming(false)
    }
  }

  const handleUndoTurn = useCallback((turnId: string) => {
    if (controller === undefined) return
    controller.dismissMutation.mutate({
      mode: 'turn',
      turnId,
    })
  }, [controller])

  const handleDiscardNoteGroup = useCallback(async () => {
    if (controller === undefined) return
    try {
      await controller.enqueueEdit([{ groupKind: 'clinical-note', action: 'discard-group' }])
      pendingEditsRef.current.clear()
      latestEditsRef.current.clear()
      saveErrorRef.current = null
      conflictErrorRef.current = null
      setLocalEdits({})
      setEditError(null)
      if (latestSignedDocument !== undefined) {
        onDocumentChange(latestSignedDocument.content)
      }
      if (!defaultRevisionOpen) setRevisionOpen(false)
    } catch (error) {
      setEditError(
        error instanceof Error
          ? error
          : new Error(messages.serviceErrorDescription),
      )
    }
  }, [controller, defaultRevisionOpen, latestSignedDocument, messages, onDocumentChange])

  const hasPendingInProgressRevision = isInProgress
    && latestSignedDocument !== undefined
    && (!!noteGroup?.reportSummary || hasAdoptedNoteContent || countSafeUnadoptedDraftsInGroup(noteGroup) > 0 || Object.keys(localEdits).length > 0)

  const [revisionPreview, setRevisionPreview] = useState<ClinicalDocumentRevisionInput>()
  const [revisionOpen, setRevisionOpen] = useState(
    defaultRevisionOpen || hasPendingInProgressRevision || openRevisionRequest > 0,
  )
  useEffect(() => {
    if (defaultRevisionOpen || hasPendingInProgressRevision) setRevisionOpen(true)
  }, [defaultRevisionOpen, hasPendingInProgressRevision])
  useEffect(() => {
    if (openRevisionRequest > 0) setRevisionOpen(true)
  }, [openRevisionRequest])
  const root = useRef<HTMLElement>(null)

  const signedPaper = latestSignedDocument && (
    <ClinicalDocumentPaper key={latestSignedDocument.documentId} locale={locale}>
      <header className="mb-4 flex flex-wrap items-baseline justify-between gap-2 border-b-2 border-border pb-3">
        <div>
          <p className="text-xs font-medium tracking-wider text-muted-foreground">{locale === 'zh-CN' ? 'ClinMesh 医疗中心 · 门诊病历' : 'ClinMesh Medical Center · Outpatient Record'}</p>
          <h4 className="mt-0.5 text-base font-semibold text-foreground">{detail.patient.name}</h4>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="success">{locale === 'zh-CN' ? `已签章 · 第 ${latestSignedDocument.revisionNumber} 版` : `Signed · v${latestSignedDocument.revisionNumber}`}</Badge>
          <time className="tabular-nums">{formatClinicalDateTime(latestSignedDocument.signedAt, locale)}</time>
        </div>
      </header>
      <ClinicalDocumentContentView content={latestSignedDocument.content} messages={messages} />
    </ClinicalDocumentPaper>
  )

  if (signedDocuments.length === 0 && !isInProgress) {
    return null
  }

  const mutationPending = confirming || controller !== undefined
    && (controller.adoptMutation.isPending || controller.dismissMutation.isPending)

  const reportReview = (field: keyof ClinicalDocumentContent) => {
    if ((field !== 'assessment' && field !== 'disposition') || reportSummary?.status === 'stale'
      || !reportSummary?.reviewFields?.includes(field)) return
    return reportReviewDecision(reportSummary, mergedDocument[field] ?? '', locale === 'zh-CN',
      text => handleFieldChange(field, text), () => jump('review'))
  }
  const renderSingleTrackEditor = () => (
    <div className="flex flex-col gap-3">
      <ClinicalRecordEditor
        initial={!latestSignedDocument}
        content={mergedDocument}
        recordChanges={ambient.recordChanges}
        group={noteGroup}
        edits={localEdits}
        review={reportReview}
        fieldSource={(field, label) => <>
          {showSources && ambient.fieldSource(field, label)}
          {field === 'auxiliaryExamination' && reportSummary?.sources.map(item =>
            <ReportSuggestion key={item.reportId + '/' + item.version} source={item} value={reportValue} zh={locale === 'zh-CN'}
              stale={reportSummary.status === 'stale'} manualEdit={() => document.getElementById('clinical-record-' + detail.caseId + '-' + field)?.focus()}
              disabled={mutationPending || !!localEdits.auxiliaryExamination} submit={choice => void adopt([choice])} />)}
        </>}
        origins={showSources ? { ...latestSignedDocument?.originSnapshot?.fieldOrigins, ...noteGroup?.fieldOrigins } : undefined}
        disabled={readOnly}
        historyRequirements={detail.clinicalHistory}
        caseId={detail.caseId}
        idPrefix={`clinical-record-${detail.caseId}`}
        resolutions={resolutions}
        locale={locale}
        measurementDrafts={measurementDrafts}
        messages={messages}
        onAdoptFill={handleAdoptFill}
        onApplySuggestion={handleApplySuggestion}
        onBlur={handleFieldBlur}
        onChange={(field, value, fromDraft) => {
          handleFieldChange(field, value, fromDraft)
        }}
        onDismissDraft={handleDismissDraft}
        pending={mutationPending}
        updates={updates}
      />
    </div>
  )

  const staleId = rejectedStaleDraftId(editError)
  const review = staleId === undefined ? undefined : [...pendingEditsRef.current].find(([, entry]) =>
    entry.adoptedFromDraftId === staleId && entry.value.trim() !== '')
  const assistantUpdates = conflictErrorRef.current === null ? [] : ALL_DOCUMENT_FIELDS.filter(field => {
    const before = pendingEditsRef.current.values().next().value?.baseGroup
    const path = clinicalDocumentFieldToChangesetPath(field)
    const drafts = (group?: ClinicalChangesetGroupView) => group?.agentDrafts.filter(d => d.fieldPath === path) ?? []
    return (field === 'auxiliaryExamination' && noteGroup?.reportSummary
      && JSON.stringify(before?.reportSummary) !== JSON.stringify(noteGroup.reportSummary))
      || JSON.stringify(drafts(before)) !== JSON.stringify(drafts(noteGroup))
  }).map(field => messages[field])
  const conflictMessage = locale === 'zh-CN'
    ? `${assistantUpdates.length ? '助手已更新' + assistantUpdates.join('、') : '病历已更新'}，本地输入已保留。请核对已保存内容后重试。`
    : `${assistantUpdates.length ? 'Assistant updated ' + assistantUpdates.join(', ') : 'Record updated'}. Review the saved content before retrying your preserved input.`

  const retrySave = () => {
    if (review) {
      const [field, entry] = review
      if (pendingEditsRef.current.get(field) !== entry) return
      const confirmed = { ...entry, revision: controller?.changeset?.rev ?? entry.revision, confirmStale: true as const }
      pendingEditsRef.current.set(field, confirmed)
      latestEditsRef.current.set(field, confirmed)
    }
    void flushEdits(!review, true).catch(() => {})
  }

  return (
    <section
      aria-labelledby="structured-clinical-document-heading"
      className="flex flex-col gap-2"
      data-changeset-section="record"
      id={elementId}
      ref={root}
      tabIndex={-1}
    >
      <RecordEditing.Provider value={trackEditing}>
      {advice && detail.consultation && <AdvicePortal>
        <ClinicalAdvice {...advice} detail={detail} patientId={detail.patient.id} caseId={detail.caseId} turns={detail.consultation.turns} locale={locale}
          history={mergedDocument.historyOfPresentIllness}
          appendHistory={readOnly || mutationPending || latestSignedDocument || resolutions.get('historyOfPresentIllness')?.mode === 'fill'
            ? undefined : value => handleFieldChange('historyOfPresentIllness', value)} />
      </AdvicePortal>}
      {demoPresetNoiseReduction ? null : (
        <ClinicalVisitKindControl key={detail.caseId} context={detail.clinicalHistory} action={actions.confirmVisitKind} messages={messages} />
      )}
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-1 bg-background py-1 text-xs">
        <h3 className="text-sm font-semibold" id="structured-clinical-document-heading">{locale === 'zh-CN' ? '门诊病历' : messages.structuredClinicalDocument}</h3>
        {ambient.toolbar}
        <span className="ms-auto" />
        {!readOnly && count > 0 && <Button agentResponsibility type="button" size="xs"
          disabled={!!editing || mutationPending || !!localEdits.auxiliaryExamination} onClick={() => void adopt(reports, pendingDrafts)}>
          <CheckIcon />{locale === 'zh-CN' ? '全部采纳' : 'Adopt all'} {count}
        </Button>}
        {!readOnly && conflictCount > 0 && <Button size="xs" variant="ghost" className="rounded-full bg-warning/10 text-warning" onClick={() => jump('conflict')}>{locale === 'zh-CN' ? '冲突' : 'Conflicts'} {conflictCount}</Button>}
        {!readOnly && reviewCount > 0 && <Button size="xs" variant="ghost" className="rounded-full bg-warning/10 text-warning" onClick={() => jump('review')}>{locale === 'zh-CN' ? '待核对' : 'Review'} {reviewCount}</Button>}
        {!readOnly && <label className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Switch checked={showSources} onCheckedChange={setShowSources} />{locale === 'zh-CN' ? '来源' : 'Sources'}
        </label>}
        {!readOnly && changesetContext?.onPreviewSign && <Button agentResponsibility type="button" size="xs" variant="outline"
          disabled={!!editing || mutationPending || changesetContext.previewSignDisabled} onClick={changesetContext.onPreviewSign}>
          <FileSignatureIcon />{locale === 'zh-CN' ? '预览并签署' : 'Preview and sign'}
        </Button>}
        {!readOnly && (latestTurnId || (!latestSignedDocument && hasAdoptedNoteContent)) && <Popover>
          <PopoverTrigger render={<Button variant="ghost" size="xs" aria-label={locale === 'zh-CN' ? '病历更多操作' : 'More record actions'} />}><EllipsisIcon /></PopoverTrigger>
          <PopoverContent className="flex w-auto flex-col items-start gap-1 p-1">
        {!readOnly && latestTurnId && <Button agentResponsibility size="xs" type="button" variant="ghost"
          disabled={mutationPending} onClick={() => handleUndoTurn(latestTurnId)}>{locale === 'zh-CN' ? '撤销本轮' : 'Undo turn'}</Button>}
        {!readOnly && latestSignedDocument === undefined && hasAdoptedNoteContent ? (
          <Button
            agentResponsibility
            disabled={mutationPending}
            onClick={() => { void handleDiscardNoteGroup() }}
            size="xs"
            type="button"
            variant="ghost"
          >
            {locale === 'zh-CN' ? '清空未签草稿' : 'Discard draft'}
          </Button>
        ) : null}
          </PopoverContent>
        </Popover>}
      </div>

      {editError === null ? null : (
        <div className="flex flex-col gap-2">
          <ErrorAlert
            message={review ? (locale === 'zh-CN' ? '引用资料已更新，请核对后确认采纳以下修改。' : 'Source data changed. Review and confirm this edit.') : conflictErrorRef.current !== null ? conflictMessage : getWorkspaceErrorMessage(editError, messages)}
            title={getWorkspaceErrorTitle(editError, messages, messages.operationFailed)}
          />
          {conflictErrorRef.current === null ? null : <details className="text-xs"><summary>{locale === 'zh-CN' ? '查看已保存内容' : 'Review saved content'}</summary><dl className="grid gap-1">{ALL_DOCUMENT_FIELDS.flatMap(field => {
            const value = noteGroup?.payload[CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]]
            return typeof value !== 'string' ? [] : [<div key={field}><dt className="font-medium">{messages[field]}</dt><dd className="whitespace-pre-wrap">{value}</dd></div>]
          })}</dl></details>}
          {review && <p className="whitespace-pre-wrap">{messages[review[0]]} · {review[1].value}</p>}
          <Button data-agent-responsibility="" type="button" size="sm" variant="outline" disabled={readOnly || mutationPending || controller?.editMutation.isPending} onClick={retrySave}>{locale === 'zh-CN' ? (conflictErrorRef.current === null ? '重试保存' : '核对后重试保存') : 'Retry save'}</Button>
        </div>
      )}

      {signedDocuments.length > 0 ? (
        <>
          {actions.revise.success ? (
            <Alert>
              <CheckIcon aria-hidden="true" />
              <AlertTitle>{messages.clinicalDocumentRevisionSaved}</AlertTitle>
            </Alert>
          ) : null}

          {!allowRevision && latestSignedDocument !== undefined ? signedPaper : null}
          {!allowRevision || latestSignedDocument === undefined ? null : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold">
                  {revisionOpen
                    ? (locale === 'zh-CN' ? '更新病历记录' : 'Update clinical document')
                    : (locale === 'zh-CN' ? '门诊病历已签署' : 'Signed clinical document')}
                </h4>
                <div className="flex flex-wrap items-center gap-2">
                  {isInProgress && hasPendingInProgressRevision ? (
                    <Button
                      agentResponsibility
                      disabled={mutationPending}
                      onClick={() => { void handleDiscardNoteGroup() }}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      {locale === 'zh-CN' ? '放弃修订草稿' : 'Discard revision draft'}
                    </Button>
                  ) : null}
                  {defaultRevisionOpen || hasPendingInProgressRevision ? null : (
                    <Button
                      onClick={() => setRevisionOpen(current => !current)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {revisionOpen
                        ? (locale === 'zh-CN' ? '收起修订表单' : 'Collapse revision form')
                        : (locale === 'zh-CN' ? '修改病历' : 'Edit clinical document')}
                    </Button>
                  )}
                </div>
              </div>

              {isInProgress && detail.clinicalDocument?.requiresReportUpdate ? (
                <p className="text-sm" role="status">
                  {locale === 'zh-CN'
                    ? `报告已回传。首次复签时，请对照第 ${latestSignedDocument.revisionNumber} 版，逐项更新评估、处置和随访。`
                    : `Reports are available. For the first revision after their return, update assessment, disposition and follow-up from version ${latestSignedDocument.revisionNumber}.`}
                </p>
              ) : null}
              {!revisionOpen ? (
                signedPaper
              ) : isInProgress && !formalCorrectionMode ? (
                renderSingleTrackEditor()
              ) : (
                /* 完诊后纠错路径：待签批变更已关闭，沿用完诊纠错修订提交 */
                <ClinicalDocumentForm
                  historyRequirements={detail.clinicalHistory}
                  content={latestSignedDocument.content}
                  formName={messages.clinicalDocumentRevisionForm}
                  idPrefix={`clinical-document-revision-${latestSignedDocument.compositionId}`}
                  includeRevisionReason
                  key={`${detail.caseId}:${latestSignedDocument.compositionId}`}
                  messages={messages}
                  onSubmit={(document, reason) => setRevisionPreview({
                    caseId: detail.caseId,
                    compositionId: latestSignedDocument.compositionId,
                    compositionVersion: latestSignedDocument.compositionVersion,
                    document,
                    encounterId: detail.encounter.id,
                    encounterVersion: detail.encounter.versionId,
                    reason,
                  })}
                  pending={actions.revise.pending}
                  pendingLabel={messages.revisingClinicalDocument}
                  submitLabel={messages.submitClinicalDocumentRevision}
                />
              )}

              <AlertDialog
                pending={actions.revise.pending}
                onOpenChange={open => {
                  if (!open) setRevisionPreview(undefined)
                }}
                open={revisionPreview !== undefined}
              >
                <AlertDialogContent className="sm:max-w-2xl">
                  <AlertDialogHeader>
                    <AlertDialogTitle>{messages.confirmClinicalDocumentRevision}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {messages.clinicalDocumentRevisionDescription}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  {revisionPreview === undefined ? null : (
                    <div className="flex max-h-[55vh] flex-col gap-4 overflow-y-auto text-sm">
                      <ClinicalDocumentContentView
                        content={revisionPreview.document}
                        messages={messages}
                      />
                      <div>
                        <div className="text-xs text-muted-foreground">{messages.revisionReason}</div>
                        <div className="mt-1 whitespace-pre-wrap break-words font-medium">
                          {revisionPreview.reason}
                        </div>
                      </div>
                    </div>
                  )}
                  <AlertDialogFooter>
                    <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
                    <AlertDialogAction
                      data-agent-confirm={messages.confirmClinicalDocumentRevisionAction}
                      disabled={actions.revise.pending}
                      onClick={() => {
                        if (revisionPreview === undefined) return
                        actions.revise.onSubmit(revisionPreview)
                        setRevisionPreview(undefined)
                      }}
                    >
                      <FileSignatureIcon data-icon="inline-start" />
                      {messages.confirmClinicalDocumentRevisionAction}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>

              {actions.revise.error === null ? null : (
                <ErrorAlert
                  message={getWorkspaceErrorMessage(actions.revise.error, messages)}
                  title={getWorkspaceErrorTitle(actions.revise.error, messages, messages.operationFailed)}
                />
              )}
            </div>
          )}

          {signedDocuments.length < 2 ? null : <section aria-labelledby="signed-clinical-document-history-heading" className="flex min-w-0 flex-col gap-3 border-t pt-5" key={detail.caseId}>
            <h4 className="text-sm font-semibold" id="signed-clinical-document-history-heading">
              {messages.signedClinicalDocumentHistory}
            </h4>
            <ol className="flex min-w-0 flex-col gap-3">
              {signedDocuments.map(document => (
                <li className="min-w-0" key={document.documentId}>
                  <details className="group rounded-md border">
                    <summary className="flex cursor-pointer list-none items-start gap-3 rounded-md p-3 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                      <span className="flex min-w-0 flex-1 flex-col gap-2">
                        <span className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline">
                            {locale === 'zh-CN' ? `第 ${document.revisionNumber} 次签署` : `Signed #${document.revisionNumber}`}
                          </Badge>
                          {document.documentId === latestSignedDocument?.documentId
                            ? <Badge variant="secondary">{locale === 'zh-CN' ? '当前生效' : 'Current'}</Badge> : null}
                          <time className="text-xs text-muted-foreground" dateTime={document.signedAt}>
                            {messages.signedAt} {formatClinicalDateTime(document.signedAt, locale)}
                          </time>
                        </span>
                        {document.revisionReason === undefined ? null : (
                          <span className="line-clamp-2 break-words text-sm text-muted-foreground">
                            {messages.revisionReason}：{document.revisionReason}
                          </span>
                        )}
                      </span>
                      <ChevronDownIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 group-open:rotate-180" />
                    </summary>
                    <div className="flex min-w-0 flex-col gap-3 border-t p-3">
                      {document.revisionReason === undefined ? null : (
                        <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                          {messages.revisionReason}：{document.revisionReason}
                        </p>
                      )}
                      <ClinicalDocumentContentView content={document.content} messages={messages} />
                    </div>
                  </details>
                </li>
              ))}
            </ol>
          </section>}
        </>
      ) : (
        <form
          aria-label={messages.structuredClinicalDocument}
          className="flex flex-col gap-3"
          onSubmit={event => {
            event.preventDefault()
          }}
        >
          {renderSingleTrackEditor()}
        </form>
      )}
      </RecordEditing.Provider>
    </section>
  )
}

const editorGridClassName = 'grid grid-cols-1 gap-0 divide-y'
const revisionGridClassName = 'grid grid-cols-1 gap-3'

function hasReproductiveHistoryContent(content: Pick<ClinicalDocumentContent, 'menstrualHistory' | 'obstetricHistory'>): boolean {
  return Boolean(content.menstrualHistory?.trim() || content.obstetricHistory?.trim())
}

function isReproductiveHistoryRequired(
  historyRequirements: ClinicalHistoryRequirements | undefined,
  field: 'menstrualHistory' | 'obstetricHistory',
): boolean {
  return (historyRequirements?.requiredFields ?? []).includes(field)
}

function ClinicalFieldLabel({ htmlFor, label, muted = false, required }: {
  htmlFor: string
  label: string
  muted?: boolean | undefined
  required: boolean
}): React.JSX.Element {
  return (
    <div className="inline-flex items-center gap-0.5">
      <FieldLabel className={cn('pe-0!', muted && 'text-muted-foreground')} htmlFor={htmlFor}>{label}</FieldLabel>
      {required ? (
        <span aria-hidden="true" data-required-indicator="" className="text-sm leading-none font-medium text-destructive select-none">
          *
        </span>
      ) : null}
    </div>
  )
}

function ReproductiveHistoryGroup({
  collapsible,
  disabled = false,
  gridClassName,
  hasContent,
  messages,
  children,
}: {
  collapsible: boolean
  disabled?: boolean | undefined
  gridClassName: string
  hasContent: boolean
  messages: ReturnType<typeof getWorkspaceMessages>
  children: (collapseAction: ReactNode) => ReactNode
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(hasContent)
  const expandButton = useRef<HTMLButtonElement>(null)
  const fieldsContainer = useRef<HTMLDivElement>(null)
  const focusTarget = useRef<'field' | 'trigger' | null>(null)
  useEffect(() => {
    if (hasContent) setExpanded(true)
  }, [hasContent])
  const isOpen = !collapsible || expanded || hasContent
  useEffect(() => {
    if (!collapsible) return
    if (focusTarget.current === 'field' && isOpen) {
      focusTarget.current = null
      fieldsContainer.current?.querySelector<HTMLTextAreaElement>('textarea:not(:disabled)')?.focus({ preventScroll: true })
    } else if (focusTarget.current === 'trigger' && !isOpen) {
      focusTarget.current = null
      expandButton.current?.focus({ preventScroll: true })
    }
  }, [collapsible, isOpen])
  if (!collapsible) return <>{children(null)}</>
  const collapseAction = isOpen && !hasContent ? (
    <Button
      aria-expanded={true}
      className="-my-1 text-muted-foreground"
      disabled={disabled}
      onClick={() => {
        focusTarget.current = 'trigger'
        setExpanded(false)
      }}
      size="xs"
      type="button"
      variant="ghost"
    >
      {messages.collapseReproductiveHistory}
      <ChevronUpIcon aria-hidden="true" data-icon="inline-end" />
    </Button>
  ) : null
  return (
    <div
      data-reproductive-history-disclosure={isOpen ? 'expanded' : 'collapsed'}
      className={cn(
        'col-span-full min-w-0',
        !isOpen && 'rounded-lg border border-dashed bg-muted/20',
      )}
    >
      {!isOpen ? (
        <Button
          aria-expanded={false}
          disabled={disabled}
          onClick={() => {
            focusTarget.current = 'field'
            setExpanded(true)
          }}
          ref={expandButton}
          type="button"
          variant="ghost"
          className="h-auto w-full justify-between gap-3 rounded-lg border border-transparent px-3 py-2 text-left font-normal hover:bg-muted/45"
        >
          <span className="min-w-0 text-sm font-medium text-muted-foreground">{messages.reproductiveHistoryGroup}</span>
          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
            {messages.expandReproductiveHistory}
            <ChevronDownIcon aria-hidden="true" className="size-3.5" />
          </span>
        </Button>
      ) : null}
      <div ref={fieldsContainer} hidden={!isOpen} className={isOpen ? gridClassName : 'hidden'}>
        {children(collapseAction)}
      </div>
    </div>
  )
}

interface EditorFieldSpec {
  field: keyof ClinicalDocumentContent
  label: string
  maxLength: number
  multiline: boolean
}

function ClinicalRecordEditor({
  initial,
  origins, group, edits, review, recordChanges,
  fieldSource,
  caseId,
  content,
  disabled,
  idPrefix,
  resolutions,
  locale,
  measurementDrafts,
  messages,
  onAdoptFill,
  onApplySuggestion,
  onBlur,
  onChange,
  onDismissDraft,
  pending,
  updates,
  historyRequirements,
}: {
  initial: boolean
  group: ClinicalChangesetGroupView | undefined
  recordChanges: ReturnType<typeof useAmbientRecordControls>['recordChanges']
  edits: Partial<Record<keyof ClinicalDocumentContent, PendingFieldEdit>>
  review(field: keyof ClinicalDocumentContent): ReturnType<typeof reportReviewDecision> | undefined
  origins: ClinicalChangesetGroupView['fieldOrigins']
  fieldSource: (field: keyof ClinicalDocumentContent, label: string) => ReactNode
  historyRequirements: ClinicalHistoryRequirements | undefined
  content: ClinicalDocumentContent
  disabled: boolean
  caseId: string
  idPrefix: string
  resolutions: ReadonlyMap<keyof ClinicalDocumentContent, ReturnType<typeof resolveScalarFieldDraftState>>
  locale: WorkspaceLocale
  measurementDrafts: ReturnType<typeof extractPhysicalExamMeasurementDrafts>
  messages: ReturnType<typeof getWorkspaceMessages>
  onAdoptFill: (draft: ChangesetAgentDraftEntry, confirmStale: boolean) => void
  onApplySuggestion: (field: keyof ClinicalDocumentContent, draft: ChangesetAgentDraftEntry, nextValue: string, confirmStale?: true) => void
  onBlur: () => void
  onChange: (field: keyof ClinicalDocumentContent, value: string, adoptedFromDraftId?: string) => void
  onDismissDraft: (draftId: string) => void
  pending: boolean
  updates: ClinicalDocumentUpdates | undefined
}): React.JSX.Element {
  const [expanded, setExpanded] = useState<ReadonlySet<keyof ClinicalDocumentContent>>(new Set())
  const focusTarget = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!focusTarget.current) return
    document.getElementById(focusTarget.current)?.focus()
    focusTarget.current = null
  }, [expanded])
  const toggle = (field: keyof ClinicalDocumentContent, open: boolean) => {
    setExpanded(previous => {
      const next = new Set(previous)
      if (open) next.add(field)
      else next.delete(field)
      return next
    })
    focusTarget.current = `${idPrefix}-${field}${open ? '' : '-expand'}`
  }
  const leadingFields: EditorFieldSpec[] = [
    { field: 'chiefComplaint', label: messages.chiefComplaint, maxLength: 1_000, multiline: false },
    { field: 'historyOfPresentIllness', label: messages.historyOfPresentIllness, maxLength: 5_000, multiline: true },
    { field: 'priorMedicalHistory', label: messages.priorMedicalHistory, maxLength: 4_000, multiline: true },
    { field: 'familyHistory', label: messages.familyHistory, maxLength: 4_000, multiline: true },
    { field: 'allergyHistory', label: messages.allergyHistory, maxLength: 4_000, multiline: true },
  ]
  const reproductiveFields: EditorFieldSpec[] = [
    { field: 'menstrualHistory', label: messages.menstrualHistory, maxLength: 4_000, multiline: true },
    { field: 'obstetricHistory', label: messages.obstetricHistory, maxLength: 4_000, multiline: true },
  ]
  const trailingFields: EditorFieldSpec[] = [
    { field: 'physicalExamination', label: messages.physicalExamination, maxLength: 4_000, multiline: true },
    { field: 'auxiliaryExamination', label: messages.auxiliaryExamination, maxLength: 4_000, multiline: true },
    { field: 'assessment', label: messages.assessment, maxLength: 4_000, multiline: true },
    { field: 'disposition', label: messages.disposition, maxLength: 4_000, multiline: true },
    { field: 'followUp', label: messages.followUp, maxLength: 4_000, multiline: true },
  ]
  const renderField = ({ field, label, maxLength, multiline }: EditorFieldSpec, collapseAction: ReactNode = null) => {
    const id = `${idPrefix}-${field}`
    const value = content[field] ?? ''
    const reproductiveHistory = field === 'menstrualHistory' || field === 'obstetricHistory'
    const optional = (initial && (field === 'disposition' || field === 'followUp'))
      || field === 'familyHistory' || field === 'allergyHistory'
      || reproductiveHistory && !isReproductiveHistoryRequired(historyRequirements, field)
    const trailing = collapseAction
    const fieldPath = clinicalDocumentFieldToChangesetPath(field)
    const resolution = resolutions.get(field)!
    const origin = origins?.[fieldPath]
    const assistant = origin && origin.adoptionMode !== 'manual'
    const edited = origin?.adoptionMode === 'ai-edited'
    const reportLines = field === 'auxiliaryExamination' && resolution.mode === 'none'
      ? pendingReportSources(group?.reportSummary, value).flatMap(source => source.previousReports?.map(old => old.line) ?? [])
      : []
    const remaining = value.split('\n').filter(line => !reportLines.includes(line.trim())).join('\n')
    const activeFillDraftId = resolution.mode === 'fill' ? resolution.draft.draftId : undefined

    return (
      <Field key={field} data-clinical-document-field={field} className="grid grid-cols-1 items-start gap-1.5 py-2 @min-[420px]/case-content:grid-cols-[5rem_minmax(0,1fr)]">
        <div className="flex flex-wrap items-center justify-between gap-0.5 py-0.5 text-muted-foreground">
          <ClinicalFieldLabel
            htmlFor={id}
            label={label}
            muted={reproductiveHistory && historyRequirements?.showByDefault === false}
            required={!optional}
          />
          {updates?.fields[field] !== undefined || trailing != null ? (
            <div className="flex items-center gap-1.5">
              {updates?.fields[field] === undefined ? null : <span className="clinical-document-update-label" role="status">{messages.clinicalDocumentFieldUpdated}</span>}
              {trailing}
            </div>
          ) : null}
        </div>
        <div className="min-w-0">
        <RecordDraftField
          maxLength={maxLength}
          change={resolution.mode === 'none' ? undefined : recordChanges.find(item => item.draftId === resolution.draft.draftId)}
          group={edits[field] ? undefined : group}
          review={resolution.mode === 'none' ? review(field) : undefined}
          currentDoctorValue={value}
          disabled={disabled}
          fieldPath={fieldPath}
          inlineDiffStrip
          locale={locale}
          onAdoptFill={onAdoptFill}
          onAppendSuggestion={(draft, nextValue, confirmStale) => onApplySuggestion(field, draft, nextValue, confirmStale)}
          onDismissDraft={onDismissDraft}
          onReplaceWithSuggestion={(draft, nextValue, confirmStale) => onApplySuggestion(field, draft, nextValue, confirmStale)}
          pending={pending}
          resolution={resolution}
        >
          <div className={cn('relative flex min-w-0 flex-col gap-1', assistant && 'rounded-sm bg-info/10')}>
            <div className={remaining !== value ? 'peer absolute inset-0 opacity-0 focus-within:static focus-within:opacity-100' : undefined}>
            <ClinicalDocumentUpdateControl field={field} updates={updates}>
              {multiline ? (
                <Textarea
                  data-dictation-case={caseId}
                  disabled={disabled}
                  className="min-h-6 field-sizing-content resize-none border-transparent bg-transparent px-1 py-0 text-sm leading-6 shadow-none hover:bg-muted/40"
                  id={id}
                  maxLength={maxLength}
                  minLength={optional ? undefined : reproductiveHistory ? 1 : 2}
                  onBlur={onBlur}
                  onChange={event => {
                    if (optional && !event.currentTarget.value.trim() && !expanded.has(field)) toggle(field, true)
                    onChange(field, event.currentTarget.value, activeFillDraftId)
                  }}
                  required={!optional}
                  value={value}
                />
              ) : (
                <Input
                  className="h-6 border-transparent bg-transparent px-1 py-0 text-sm shadow-none hover:bg-muted/40"
                  data-dictation-case={caseId}
                  disabled={disabled}
                  id={id}
                  maxLength={maxLength}
                  minLength={optional ? undefined : 2}
                  onBlur={onBlur}
                  onChange={event => {
                    if (optional && !event.currentTarget.value.trim() && !expanded.has(field)) toggle(field, true)
                    onChange(field, event.currentTarget.value, activeFillDraftId)
                  }}
                  required={!optional}
                  value={value}
                />
              )}
            </ClinicalDocumentUpdateControl>
            </div>
            {remaining !== value && <div className="px-1 text-sm leading-6 whitespace-pre-wrap peer-focus-within:hidden">{remaining}</div>}
          </div>
        </RecordDraftField>
        {resolution.mode !== 'none' && group?.agentDrafts.filter(other =>
          other.fieldPath === fieldPath && other.draftId !== resolution.draft.draftId
          && other.turnId.startsWith('ambient-trigger:') && !resolution.draft.turnId.startsWith('ambient-trigger:')
          && other.proposedByActorId === resolution.draft.proposedByActorId && !other.ambientSource && !resolution.draft.ambientSource
        ).map(other => <RecordDraftField key={other.draftId} alternative
          maxLength={maxLength} change={recordChanges.find(item => item.draftId === other.draftId)}
          currentDoctorValue={resolution.mode === 'fill' ? '' : value} disabled={disabled} fieldPath={fieldPath}
          locale={locale} pending={pending} onAdoptFill={onAdoptFill} onDismissDraft={onDismissDraft}
          onAppendSuggestion={(draft, next, stale) => onApplySuggestion(field, draft, next, stale)}
          onReplaceWithSuggestion={(draft, next, stale) => onApplySuggestion(field, draft, next, stale)}
          resolution={resolveScalarFieldDraftState({ group: { ...group, agentDrafts: [other] }, fieldPath })}>{null}</RecordDraftField>)}
        {resolution.mode !== 'none' && review(field) && <RecordSuggestionRow decision={review(field)} zh={locale === 'zh-CN'} disabled={disabled || pending} />}
            {assistant && <span className="text-xs text-muted-foreground" title={origin.rationale}>
              {locale === 'zh-CN' ? edited ? '基于助手修改' : '采纳助手' : edited ? 'Edited from assistant' : 'Assistant accepted'}
            </span>}
            {fieldSource(field, label)}
            {field === 'physicalExamination' ? (
              <PhysicalExamMeasurementsDraftList
                disabled={disabled}
                drafts={measurementDrafts}
                locale={locale}
                onAdopt={onAdoptFill}
                onDismiss={onDismissDraft}
                pending={pending}
              />
            ) : null}
        </div>
      </Field>
    )
  }
  const folded: EditorFieldSpec[] = []
  const fields = [...leadingFields, ...reproductiveFields, ...trailingFields].map(spec => {
    const { field, label } = spec
    const optional = field === 'familyHistory' || ((field === 'menstrualHistory' || field === 'obstetricHistory')
      && !isReproductiveHistoryRequired(historyRequirements, field))
    if (!optional || content[field]?.trim() || resolutions.get(field)?.mode !== 'none' || disabled) return renderField(spec)
    if (!expanded.has(field)) {
      folded.push(spec)
      return null
    }
    return renderField(spec, <Button size="xs" variant="ghost" type="button" onClick={() => toggle(field, false)}
      aria-label={locale === 'zh-CN' ? '收起' + label : 'Collapse ' + label}><ChevronUpIcon /></Button>)
  })
  return (
    <FieldGroup className={editorGridClassName}>
      {fields}
      {folded.length > 0 && <div className="flex flex-wrap gap-1 py-2 text-muted-foreground">
        {folded.map(({ field, label }) => <Button key={field} type="button" id={`${idPrefix}-${field}-expand`} variant="ghost"
          size="xs" onClick={() => toggle(field, true)}><PlusIcon />{label}</Button>)}
      </div>}
    </FieldGroup>
  )
}

function readFormDocument(form: HTMLFormElement): { document: ClinicalDocumentContent; reason: string } {
  const data = new FormData(form)
  return {
    document: {
      allergyHistory: String(data.get('allergyHistory') ?? ''),
      assessment: String(data.get('assessment') ?? ''),
      auxiliaryExamination: String(data.get('auxiliaryExamination') ?? ''),
      chiefComplaint: String(data.get('chiefComplaint') ?? ''),
      disposition: String(data.get('disposition') ?? ''),
      followUp: String(data.get('followUp') ?? ''),
      familyHistory: String(data.get('familyHistory') ?? ''),
      menstrualHistory: String(data.get('menstrualHistory') ?? ''),
      obstetricHistory: String(data.get('obstetricHistory') ?? ''),
      historyOfPresentIllness: String(data.get('historyOfPresentIllness') ?? ''),
      physicalExamination: String(data.get('physicalExamination') ?? ''),
      priorMedicalHistory: String(data.get('priorMedicalHistory') ?? ''),
    },
    reason: String(data.get('revisionReason') ?? ''),
  }
}

function ClinicalDocumentForm({
  historyRequirements,
  content,
  formName,
  idPrefix,
  includeRevisionReason = false,
  messages,
  onSubmit,
  pending,
  pendingLabel,
  submitLabel,
}: {
  historyRequirements: ClinicalHistoryRequirements | undefined
  content: ClinicalDocumentContent
  formName: string
  idPrefix: string
  includeRevisionReason?: boolean
  messages: ReturnType<typeof getWorkspaceMessages>
  onSubmit: (document: ClinicalDocumentContent, reason: string) => void
  pending: boolean
  pendingLabel: string
  submitLabel: string
}): React.JSX.Element {
  const formRef = useRef<HTMLFormElement>(null)
  const [reasonText, setReasonText] = useState('')
  const [reproductiveDraft, setReproductiveDraft] = useState(() => ({
    menstrualHistory: content.menstrualHistory ?? '',
    obstetricHistory: content.obstetricHistory ?? '',
  }))
  return (
    <form
      aria-label={formName}
      ref={formRef}
      onSubmit={event => {
        event.preventDefault()
        const { document, reason } = readFormDocument(event.currentTarget)
        onSubmit(document, reason)
      }}
    >
      <FieldGroup className={revisionGridClassName}>
        <Field className="flex flex-col gap-1.5 col-span-full">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-chief-complaint`} label={messages.chiefComplaint} required />
          <Textarea
            defaultValue={content.chiefComplaint}
            id={`${idPrefix}-chief-complaint`}
            maxLength={1_000}
            minLength={2}
            name="chiefComplaint"
            required
          />
        </Field>
        <Field className="flex flex-col gap-1.5">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-history`} label={messages.historyOfPresentIllness} required />
          <Textarea
            className="min-h-20"
            defaultValue={content.historyOfPresentIllness}
            id={`${idPrefix}-history`}
            maxLength={5_000}
            minLength={2}
            name="historyOfPresentIllness"
            required
          />
        </Field>
        <Field className="flex flex-col gap-1.5">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-prior-history`} label={messages.priorMedicalHistory} required />
          <Textarea
            defaultValue={content.priorMedicalHistory}
            id={`${idPrefix}-prior-history`}
            maxLength={4_000}
            minLength={2}
            name="priorMedicalHistory"
            required
          />
        </Field>
        {(['familyHistory', 'allergyHistory'] as const).map(field => (
          <Field key={field} className="flex flex-col gap-1.5">
            <ClinicalFieldLabel htmlFor={`${idPrefix}-${field}`} label={messages[field]} required={false} />
            <Textarea defaultValue={content[field] ?? ''} id={`${idPrefix}-${field}`} maxLength={4_000} name={field} />
          </Field>
        ))}
        <ReproductiveHistoryGroup
          key={`${idPrefix}-reproductive`}
          collapsible={historyRequirements?.showByDefault === false}
          disabled={pending}
          gridClassName={revisionGridClassName}
          hasContent={hasReproductiveHistoryContent(reproductiveDraft)}
          messages={messages}
        >
          {collapseAction => (['menstrualHistory', 'obstetricHistory'] as const).map(field => {
            const required = isReproductiveHistoryRequired(historyRequirements, field)
            const trailing = field === 'obstetricHistory' ? collapseAction : null
            return (
              <Field key={field} className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <ClinicalFieldLabel
                    htmlFor={`${idPrefix}-${field}`}
                    label={messages[field]}
                    muted={historyRequirements?.showByDefault === false}
                    required={required}
                  />
                  {trailing}
                </div>
                <Textarea
                  defaultValue={content[field] ?? ''}
                  id={`${idPrefix}-${field}`}
                  maxLength={4_000}
                  name={field}
                  onChange={event => {
                    const value = event.currentTarget.value
                    setReproductiveDraft(current => ({ ...current, [field]: value }))
                  }}
                  required={required}
                />
              </Field>
            )
          })}
        </ReproductiveHistoryGroup>
        <Field className="flex flex-col gap-1.5">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-examination`} label={messages.physicalExamination} required />
          <Textarea
            defaultValue={content.physicalExamination}
            id={`${idPrefix}-examination`}
            maxLength={4_000}
            minLength={2}
            name="physicalExamination"
            required
          />
        </Field>
        <Field className="flex flex-col gap-1.5">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-auxiliary`} label={messages.auxiliaryExamination} required />
          <Textarea
            defaultValue={content.auxiliaryExamination}
            id={`${idPrefix}-auxiliary`}
            maxLength={4_000}
            minLength={2}
            name="auxiliaryExamination"
            required
          />
        </Field>
        <Field className="flex flex-col gap-1.5">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-assessment`} label={messages.assessment} required />
          <Textarea
            defaultValue={content.assessment}
            id={`${idPrefix}-assessment`}
            maxLength={4_000}
            minLength={2}
            name="assessment"
            required
          />
        </Field>
        <Field className="flex flex-col gap-1.5">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-disposition`} label={messages.disposition} required />
          <Textarea
            defaultValue={content.disposition}
            id={`${idPrefix}-disposition`}
            maxLength={4_000}
            minLength={2}
            name="disposition"
            required
          />
        </Field>
        <Field className="flex flex-col gap-1.5 col-span-full">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-follow-up`} label={messages.followUp} required />
          <Textarea
            defaultValue={content.followUp}
            id={`${idPrefix}-follow-up`}
            maxLength={4_000}
            minLength={2}
            name="followUp"
            required
          />
        </Field>
        {includeRevisionReason ? (
          <Field className="flex flex-col gap-1.5 col-span-full">
            <ClinicalFieldLabel htmlFor={`${idPrefix}-reason`} label={messages.revisionReason} required />
            <Textarea
              id={`${idPrefix}-reason`}
              maxLength={500}
              minLength={2}
              name="revisionReason"
              onChange={event => setReasonText(event.currentTarget.value)}
              required
            />
          </Field>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2 col-span-full">
          <Button
            data-unavailable={includeRevisionReason && reasonText.trim().length < 2 ? '' : undefined}
            disabled={pending}
            type="submit"
            variant="outline"
          >
            {pending
              ? <RefreshCwIcon aria-hidden="true" className="animate-spin" data-icon="inline-start" />
              : <ClipboardPenIcon aria-hidden="true" data-icon="inline-start" />}
            {pending ? pendingLabel : submitLabel}
          </Button>
        </div>
      </FieldGroup>
    </form>
  )
}

export function ClinicalDocumentContentView({ content, messages }: {
  content: ClinicalDocumentContent
  messages: ReturnType<typeof getWorkspaceMessages>
}): React.JSX.Element {
  const fields = ['chiefComplaint', 'historyOfPresentIllness', 'priorMedicalHistory', 'familyHistory', 'allergyHistory', 'menstrualHistory', 'obstetricHistory', 'physicalExamination',
    'auxiliaryExamination', 'assessment', 'disposition', 'followUp'] as const
  return (
    <dl className="grid grid-cols-1 gap-3 text-sm @min-[768px]/case-content:grid-cols-2">
      {fields.map(field => {
        if (content[field] === undefined) return null
        return <div key={field} data-clinical-document-field={field}>
          <dt className="text-muted-foreground">{messages[field]}</dt>
          <dd className="whitespace-pre-wrap break-words font-medium">{content[field] || messages.clinicalHistoryNotRecorded}</dd>
        </div>
      })}
    </dl>
  )
}
