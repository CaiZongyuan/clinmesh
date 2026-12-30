import { Popover, PopoverContent, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { RecordEditing, RecordSuggestionRow } from './record-suggestion-row.tsx'
import { noteDraftMode, noteFieldLimit, RecordDraftField } from './record-draft-field.tsx'
import {
  ClinicalDocumentPaperContentBody,
  ClinicalDocumentPaperDiagnosisSection,
  ClinicalDocumentPaperFrame,
  ClinicalDocumentPaperVitalsStrip,
  ClinicalDocumentZoomControl,
  DEFAULT_EMR_PAPER_ZOOM,
  extractPaperDiagnoses,
  hasLeadingVitalsText,
  printPaperElement,
  useResolvedPaperDiagnoses,
  type ClinicalDocumentPaperMeta,
  type EmrPaperZoomPercent,
  type PaperDiagnosisEntry,
} from './clinical-document-paper.tsx'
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
  ClinicalNoteReportSummary,
  ClinicianFieldEditOperation,
  ReportChoice,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalCatalog, ClinicalDocumentContent, ClinicalHistoryRequirements, DoctorCaseDetail } from '@clinmesh/contracts/his'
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
  EyeIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  ClipboardPenIcon,
  FileSignatureIcon,
  PencilIcon,
  PlusIcon,
  PrinterIcon,
  RefreshCwIcon,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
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
import {
  MILD_OBSERVATION_CLOSURE_TEMPLATE,
  resolveMildObservationFieldValue,
  type MildObservationMergeMode,
} from './mild-observation-closure-model.ts'

const loadMildObservationClosureDialog = () => import('./mild-observation-closure.tsx').then(
  mod => ({ default: mod.MildObservationClosureDialog }),
)
const MildObservationClosureDialog = lazyWorkspace(loadMildObservationClosureDialog, 'overlay')
import { DoctorDraftField as Field } from './doctor-draft-fields.tsx'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import {
  DEFAULT_EMPTY_PRIOR_HISTORY,
  PREVISIT_IMPORTABLE_FIELDS,
  computeImportedFieldWriteValue,
  computePrevisitImportRevert,
  getLatestActiveImportBatch,
  getLatestSignedImportFields,
  usePrevisitImportStore,
  type PrevisitFieldCurrentState,
  type PrevisitImportActionFeedback,
  type PrevisitImportBatch,
  type PrevisitImportedFieldRecord,
  type PrevisitImportableField,
  type PrevisitRecordEditorBridge,
} from './previsit-import-mapper.ts'

export type { ClinicalDocumentPaperMeta }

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
  diagnosisCatalog,
  updates,
  elementId,
  locale,
  messages,
  onDocumentChange,
  onVisibleChiefComplaintChange,
  paperMeta,
  previewResult: propPreviewResult,
  scope,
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
  diagnosisCatalog?: ClinicalCatalog['diagnoses'] | undefined
  updates?: ClinicalDocumentUpdates | undefined
  elementId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onDocumentChange: (document: ClinicalDocumentContent) => void
  onVisibleChiefComplaintChange?: ((next: VisibleChiefComplaintState) => void) | undefined
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  scope?: string | undefined
  workingDocument: ClinicalDocumentContent
  hideInlineActions?: boolean | undefined
  defaultRevisionOpen?: boolean | undefined
  formalCorrectionMode?: boolean | undefined
  openRevisionRequest?: number | undefined
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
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
  const diagnosisGroup: ClinicalChangesetGroupView | undefined = isInProgress
    ? findOpenDraftGroup(controller?.changeset, 'diagnosis-set')
    : undefined
  const paperDiagnoses = useResolvedPaperDiagnoses(detail, diagnosisCatalog, locale, diagnosisGroup)
  const [paperMode, setPaperMode] = useState<'edit' | 'clean'>('edit')
  const [zoomPercent, setZoomPercent] = useState<EmrPaperZoomPercent>(DEFAULT_EMR_PAPER_ZOOM)
  const paperRef = useRef<HTMLElement>(null)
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
  const latestWorkingDocumentRef = useRef(workingDocument)
  latestWorkingDocumentRef.current = workingDocument
  const latestControllerRef = useRef(controller)
  latestControllerRef.current = controller
  const latestOnDocumentChangeRef = useRef(onDocumentChange)
  latestOnDocumentChangeRef.current = onDocumentChange

  const activeScopeKey = scope ?? advice?.scope
  const batchesForCase = usePrevisitImportStore(state => state.batchesByCase[detail.caseId])
  const registerEditorBridge = usePrevisitImportStore(state => state.registerEditorBridge)
  const unregisterEditorBridge = usePrevisitImportStore(state => state.unregisterEditorBridge)
  const activeImportBatch = useMemo(
    () => getLatestActiveImportBatch(batchesForCase, activeScopeKey),
    [activeScopeKey, batchesForCase],
  )
  const verifiedImportedFields = useMemo(
    () => getLatestSignedImportFields(batchesForCase, activeScopeKey),
    [activeScopeKey, batchesForCase],
  )

  const previsitFieldStates = useMemo((): Readonly<Record<PrevisitImportableField, PrevisitFieldCurrentState>> => {
    const result = {} as Record<PrevisitImportableField, PrevisitFieldCurrentState>
    for (const field of PREVISIT_IMPORTABLE_FIELDS) {
      const payloadKey = CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]
      const serverValue = noteGroup !== undefined && typeof noteGroup.payload[payloadKey] === 'string'
        ? noteGroup.payload[payloadKey]
        : undefined
      const localValue = localEdits[field]?.value
      const persistedDraftValue = detail.clinicalDocument?.draft?.[field]
      const baseline = workingDocument[field] ?? baseDocument[field] ?? ''
      const currentValue = mergedDocument[field] ?? ''
      const isEmptySystemPrior = field === 'priorMedicalHistory'
        && detail.priorFacts.length === 0
        && currentValue.trim() === DEFAULT_EMPTY_PRIOR_HISTORY
      const isTriagePrefill = (field === 'chiefComplaint' || field === 'historyOfPresentIllness')
        && latestSignedDocument === undefined
        && detail.clinicalDocument?.draft === undefined
        && baseline === baseDocument[field]
      const hasServerNonEmpty = serverValue !== undefined && serverValue.trim().length > 0
      const hasLocalNonEmpty = localValue !== undefined && localValue.trim().length > 0
      const hasPersistedNonEmpty = persistedDraftValue !== undefined
        && persistedDraftValue.trim().length > 0
        && !(field === 'priorMedicalHistory' && persistedDraftValue.trim() === DEFAULT_EMPTY_PRIOR_HISTORY)
      const hasBaselineDoctorContent = !isTriagePrefill && !isEmptySystemPrior && currentValue.trim().length > 0
      const protectedByDefault = hasServerNonEmpty || hasLocalNonEmpty || hasPersistedNonEmpty || hasBaselineDoctorContent
      result[field] = {
        currentValue,
        protectedByDefault,
      }
    }
    return result
  }, [baseDocument, detail.clinicalDocument?.draft, detail.priorFacts.length, latestSignedDocument, localEdits, mergedDocument, noteGroup, workingDocument])

  const previsitCurrentValues = useMemo((): Readonly<Record<PrevisitImportableField, string>> => ({
    chiefComplaint: mergedDocument.chiefComplaint ?? '',
    historyOfPresentIllness: mergedDocument.historyOfPresentIllness ?? '',
    priorMedicalHistory: mergedDocument.priorMedicalHistory ?? '',
    allergyHistory: mergedDocument.allergyHistory ?? '',
    familyHistory: mergedDocument.familyHistory ?? '',
    menstrualHistory: mergedDocument.menstrualHistory ?? '',
    obstetricHistory: mergedDocument.obstetricHistory ?? '',
  }), [mergedDocument])

  const previsitCanImport = !readOnly
    && latestSignedDocument === undefined
    && detail.encounter.status === 'in-progress'
    && detail.status !== 'awaiting-doctor'
    && detail.status !== 'awaiting-triage'

  const previsitHasDoctorNoteContent = latestSignedDocument !== undefined
    || detail.clinicalDocument?.draft !== undefined
    || hasAdoptedNoteContent
    || detail.status === 'awaiting-revisit'
    || detail.status === 'revisit-draft'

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

  const applyPrevisitImport = useCallback<PrevisitRecordEditorBridge['applyImport']>(async ({
    drafts,
    selectedFields,
    handoffKey,
    scopeKey,
  }) => {
    const activeController = latestControllerRef.current
    if (activeController === undefined || latestSignedRef.current !== undefined) {
      throw new Error(locale === 'zh-CN' ? '当前病历不可导入诊前自述' : 'Record is not editable for previsit import')
    }
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = undefined
    }
    const selectedSet = new Set<PrevisitImportableField>(selectedFields)
    const draftByField = new Map(drafts.map(item => [item.field, item]))
    const currentGroup = latestNoteGroupRef.current
    const currentMerged = latestMergedRef.current
    const nextWorking: ClinicalDocumentContent = { ...latestWorkingDocumentRef.current }
    const operations: ClinicianFieldEditOperation[] = []
    const fieldsRecord: Partial<Record<PrevisitImportableField, PrevisitImportedFieldRecord>> = {}
    const importedFields: PrevisitImportableField[] = []
    const skippedFields: PrevisitImportableField[] = []

    for (const field of PREVISIT_IMPORTABLE_FIELDS) {
      const draft = draftByField.get(field)
      if (!draft) continue
      if (!selectedSet.has(field)) {
        skippedFields.push(field)
        continue
      }
      const payloadKey = CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]
      const hadServerValue = currentGroup !== undefined && typeof currentGroup.payload[payloadKey] === 'string'
      const previousValue = currentMerged[field] ?? ''
      const writtenValue = computeImportedFieldWriteValue(field, previousValue, draft.value)
      const fieldPath = clinicalDocumentFieldToChangesetPath(field)
      operations.push({ kind: 'set', fieldPath, value: writtenValue })
      nextWorking[field] = writtenValue
      fieldsRecord[field] = {
        field,
        previousValue,
        hadServerValue,
        importedValue: writtenValue,
        citations: draft.citations,
      }
      importedFields.push(field)
    }

    if (operations.length === 0) {
      const emptyBatch: PrevisitImportBatch = {
        batchId: crypto.randomUUID(),
        caseId: detail.caseId,
        scopeKey,
        handoffKey,
        importedAt: new Date().toISOString(),
        fields: {},
        importedFields: [],
        skippedFields,
      }
      return emptyBatch
    }

    // Preserve any unrelated pending manual edits before enqueueing the batch patch.
    if (pendingEditsRef.current.size > 0) {
      for (const field of importedFields) {
        pendingEditsRef.current.delete(field)
        latestEditsRef.current.delete(field)
      }
      if (pendingEditsRef.current.size > 0) {
        await flushEdits(false)
      }
    }

    const updatedGroup = latestNoteGroupRef.current
    const saved = await activeController.enqueueEdit([{
      groupKind: 'clinical-note',
      ...(updatedGroup ? { groupId: updatedGroup.groupId } : {}),
      action: 'patch',
      operations,
    }], { expectedRev: activeController.changeset?.rev ?? 0 })

    latestNoteGroupRef.current = findOpenDraftGroup(saved, 'clinical-note')
    setLocalEdits(prev => {
      const next = { ...prev }
      for (const field of importedFields) delete next[field]
      return next
    })
    latestOnDocumentChangeRef.current(nextWorking)

    const batch: PrevisitImportBatch = {
      batchId: crypto.randomUUID(),
      caseId: detail.caseId,
      scopeKey,
      handoffKey,
      importedAt: new Date().toISOString(),
      fields: fieldsRecord,
      importedFields,
      skippedFields,
    }
    const feedback: PrevisitImportActionFeedback = {
      kind: 'imported',
      batchId: batch.batchId,
      scopeKey,
      importedFields,
      skippedFields,
    }
    usePrevisitImportStore.getState().recordImportBatch(detail.caseId, batch, feedback)
    return batch
  }, [detail.caseId, flushEdits, locale])

  const revertPrevisitImport = useCallback<PrevisitRecordEditorBridge['revertImport']>(async (batchId) => {
    const activeController = latestControllerRef.current
    const batches = usePrevisitImportStore.getState().batchesByCase[detail.caseId]
    const targetBatch = batchId
      ? batches?.find(item => item.batchId === batchId && !item.revertedAt && (!activeScopeKey || item.scopeKey === activeScopeKey))
      : getLatestActiveImportBatch(batches, activeScopeKey)
    if (!targetBatch) {
      return { kind: 'reverted', batchId: batchId ?? '', revertedFields: [], preservedEditedFields: [] }
    }
    if (activeController === undefined || latestSignedRef.current !== undefined) {
      throw new Error(locale === 'zh-CN' ? '已签署或只读病历不可撤回导入' : 'Signed or read-only record cannot revert import')
    }
    if (debounceTimerRef.current !== undefined) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = undefined
    }

    const { revertedFields, preservedEditedFields, operations, restoredValues } = computePrevisitImportRevert({
      batch: targetBatch,
      currentValues: latestMergedRef.current,
      baseValues: latestBaseRef.current,
    })

    for (const field of revertedFields) {
      pendingEditsRef.current.delete(field)
      latestEditsRef.current.delete(field)
    }

    // Flush any doctor edits that were still inside the debounce window so preserved edits persist.
    if (pendingEditsRef.current.size > 0) {
      await flushEdits(false)
    }

    if (operations.length > 0) {
      const currentGroup = latestNoteGroupRef.current
      const changesetOps: ClinicianFieldEditOperation[] = operations.map(op => {
        const fieldPath = clinicalDocumentFieldToChangesetPath(op.field)
        return op.kind === 'clear'
          ? { kind: 'clear', fieldPath }
          : { kind: 'set', fieldPath, value: op.restoreValue }
      })
      const saved = await activeController.enqueueEdit([{
        groupKind: 'clinical-note',
        ...(currentGroup ? { groupId: currentGroup.groupId } : {}),
        action: 'patch',
        operations: changesetOps,
      }], { expectedRev: activeController.changeset?.rev ?? 0 })
      latestNoteGroupRef.current = findOpenDraftGroup(saved, 'clinical-note')

      setLocalEdits(prev => {
        const next = { ...prev }
        for (const field of revertedFields) delete next[field]
        return next
      })
      const nextWorking: ClinicalDocumentContent = { ...latestWorkingDocumentRef.current }
      for (const field of revertedFields) {
        nextWorking[field] = restoredValues[field] ?? ''
      }
      latestOnDocumentChangeRef.current(nextWorking)
    }

    const feedback: PrevisitImportActionFeedback = {
      kind: 'reverted',
      batchId: targetBatch.batchId,
      scopeKey: targetBatch.scopeKey,
      revertedFields,
      preservedEditedFields,
    }
    usePrevisitImportStore.getState().markBatchReverted(detail.caseId, targetBatch.batchId, feedback)
    return feedback
  }, [activeScopeKey, detail.caseId, flushEdits, locale])

  const editorBridge = useMemo<PrevisitRecordEditorBridge>(() => ({
    caseId: detail.caseId,
    canImport: previsitCanImport,
    isSigned: latestSignedDocument !== undefined,
    signedRevisionNumber: latestSignedDocument?.revisionNumber,
    hasDoctorNoteContent: previsitHasDoctorNoteContent,
    currentValues: previsitCurrentValues,
    fieldStates: previsitFieldStates,
    applyImport: applyPrevisitImport,
    revertImport: revertPrevisitImport,
  }), [
    applyPrevisitImport,
    detail.caseId,
    latestSignedDocument,
    previsitCanImport,
    previsitCurrentValues,
    previsitFieldStates,
    previsitHasDoctorNoteContent,
    revertPrevisitImport,
  ])

  useEffect(() => {
    registerEditorBridge(detail.caseId, editorBridge)
    return () => {
      unregisterEditorBridge(detail.caseId, editorBridge)
    }
  }, [detail.caseId, editorBridge, registerEditorBridge, unregisterEditorBridge])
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
  const needsReportReview = (field: keyof ClinicalDocumentContent) =>
    (field === 'assessment' || field === 'disposition') && reportSummary?.reviewFields?.includes(field)
  let conflictCount = 0
  let reviewCount = reportSummary?.status === 'stale' ? 0 : reportSummary?.reviewFields?.length ?? 0
  for (const [field, resolution] of resolutions) {
    if (resolution.mode === 'none' || localEdits[field]?.adoptedFromDraftId === resolution.draft.draftId) continue
    const mode = noteDraftMode(resolution, mergedDocument[field] ?? '', localEdits[field] ? undefined : noteGroup)
    if (mode === 'conflict') conflictCount++
    else if (!mode) reviewCount++
    else if (!needsReportReview(field)) pendingDrafts.push({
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
  const reports = localEdits.auxiliaryExamination ? [] : safeReports(reportSummary, reportValue, batchValue)
  reviewCount += reportSummary?.status === 'stale' ? reportSummary.sources.length
    : pendingReportSources(reportSummary, reportValue).length - reports.length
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
    defaultRevisionOpen || !!detail.clinicalDocument?.requiresReportUpdate || hasPendingInProgressRevision || openRevisionRequest > 0,
  )
  useEffect(() => {
    if (defaultRevisionOpen || !!detail.clinicalDocument?.requiresReportUpdate || hasPendingInProgressRevision) setRevisionOpen(true)
  }, [defaultRevisionOpen, detail.clinicalDocument?.requiresReportUpdate, hasPendingInProgressRevision])
  useEffect(() => {
    if (openRevisionRequest > 0) setRevisionOpen(true)
  }, [openRevisionRequest])
  const root = useRef<HTMLElement>(null)

  const signedPaper = latestSignedDocument && (
    <div className="cm-emr-stage">
      <div className="cm-emr-print-hide mb-2 flex justify-end">
        <Badge variant="success" data-clinical-record-verification-status="doctor-verified-signed">
          {zh ? '医生已核验并签署' : 'Doctor verified & signed'}
        </Badge>
      </div>
      <ClinicalDocumentPaperFrame
        clean
        detail={detail}
        key={latestSignedDocument.documentId}
        locale={locale}
        messages={messages}
        paperMeta={paperMeta}
        paperRef={paperRef}
        revisionNumber={latestSignedDocument.revisionNumber}
        signed
        signedAt={latestSignedDocument.signedAt}
        zoomPercent={zoomPercent}
      >
        <ClinicalDocumentContentView
          content={latestSignedDocument.content}
          detail={detail}
          diagnoses={paperDiagnoses}
          locale={locale}
          messages={messages}
          verifiedImportedFields={verifiedImportedFields}
        />
      </ClinicalDocumentPaperFrame>
    </div>
  )

  const [mildClosureApplying, setMildClosureApplying] = useState(false)
  const [mildClosureDialogOpen, setMildClosureDialogOpen] = useState(false)

  const hasActivePrescription = (detail.medicationConclusion?.prescriptions ?? []).some(
    prescription => !['withdrawn', 'returned'].includes(prescription.status),
  )
  const hasUnresolvedReturnedPrescription = (controller?.changeset?.groups ?? []).some(
    group => group.groupKind === 'prescription-sheet'
      && group.downstreamStatus === 'returned'
      && group.returnResolution === null,
  )
  const openPrescriptionGroup = isInProgress
    ? findOpenDraftGroup(controller?.changeset, 'prescription-sheet')
    : undefined
  const hasPrescriptionDraft = detail.medicationConclusion?.draft !== undefined
    || (
      openPrescriptionGroup !== undefined
      && (
        hasAdoptedGroupContent('prescription-sheet', openPrescriptionGroup.payload)
        || countSafeUnadoptedDraftsInGroup(openPrescriptionGroup) > 0
      )
    )
  const hasActiveOrDraftInvestigation = (detail.laboratoryRequests?.requests ?? []).some(request => request.status !== 'cancelled')
    || (detail.examinationRequests?.requests ?? []).some(request => request.status !== 'cancelled')
    || (detail.imagingRequests?.requests ?? []).some(request => request.status !== 'cancelled')
    || (detail.pathologyRequests?.requests ?? []).some(request => request.status !== 'cancelled')
    || detail.laboratoryRequests?.draft !== undefined
    || detail.examinationRequests?.draft !== undefined
    || detail.imagingRequests?.draft !== undefined
    || detail.pathologyRequests?.draft !== undefined
    || (controller?.changeset?.groups ?? []).some(group => (
      group.status === 'draft'
      && group.groupKind === 'investigation-batch'
      && (
        hasAdoptedGroupContent('investigation-batch', group.payload)
        || countSafeUnadoptedDraftsInGroup(group) > 0
      )
    ))
  const canShowMildObservationClosure = !readOnly
    && !formalCorrectionMode
    && detail.requiresSameVisitReview !== true
    && !hasActivePrescription
    && !hasUnresolvedReturnedPrescription
    && !hasPrescriptionDraft
    && !hasActiveOrDraftInvestigation

  const readDoctorWrittenConclusionField = useCallback((field: 'disposition' | 'followUp'): string => {
    const resolution = resolutions.get(field)
    const payloadKey = CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]
    const serverValue = noteGroup !== undefined && typeof noteGroup.payload[payloadKey] === 'string'
      ? noteGroup.payload[payloadKey]
      : undefined
    if (localEdits[field] !== undefined) return localEdits[field].value
    if (serverValue !== undefined) return serverValue
    if (resolution?.mode === 'fill') return ''
    return mergedDocument[field] ?? ''
  }, [localEdits, mergedDocument, noteGroup, resolutions])

  const applyMildObservationClosure = useCallback(async (mode: MildObservationMergeMode) => {
    if (controller === undefined || readOnly) return
    const template = MILD_OBSERVATION_CLOSURE_TEMPLATE[locale]
    const existingDisposition = readDoctorWrittenConclusionField('disposition')
    const existingFollowUp = readDoctorWrittenConclusionField('followUp')
    const nextDisposition = resolveMildObservationFieldValue(existingDisposition, template.disposition, mode)
    const nextFollowUp = resolveMildObservationFieldValue(existingFollowUp, template.followUp, mode)

    setMildClosureApplying(true)
    setEditError(null)
    try {
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = undefined
      }
      pendingEditsRef.current.delete('disposition')
      pendingEditsRef.current.delete('followUp')
      latestEditsRef.current.delete('disposition')
      latestEditsRef.current.delete('followUp')
      if (pendingEditsRef.current.size > 0) {
        await flushEdits(false)
      }

      const currentGroup = latestNoteGroupRef.current
      const noteOperations: ClinicianFieldEditOperation[] = []
      const serverDisposition = currentGroup !== undefined && typeof currentGroup.payload.disposition === 'string'
        ? currentGroup.payload.disposition
        : undefined
      const serverFollowUp = currentGroup !== undefined && typeof currentGroup.payload.followUp === 'string'
        ? currentGroup.payload.followUp
        : undefined
      if (nextDisposition.trim().length > 0 && nextDisposition !== serverDisposition) {
        noteOperations.push({ kind: 'set', fieldPath: 'clinicalNote.disposition', value: nextDisposition })
      }
      if (nextFollowUp.trim().length > 0 && nextFollowUp !== serverFollowUp) {
        noteOperations.push({ kind: 'set', fieldPath: 'clinicalNote.followUp', value: nextFollowUp })
      }

      const edits: Array<Parameters<ClinicalChangesetController['enqueueEdit']>[0][number]> = []
      if (noteOperations.length > 0) {
        edits.push({
          groupKind: 'clinical-note',
          ...(currentGroup ? { groupId: currentGroup.groupId } : {}),
          action: 'patch',
          operations: noteOperations,
        })
      }
      const noMedGroup = findOpenDraftGroup(controller.changeset, 'medication-conclusion')
      const shouldDraftNoMed = detail.medicationConclusion?.noMedication === undefined
        && !hasActivePrescription
        && !hasUnresolvedReturnedPrescription
        && !hasPrescriptionDraft
        && noMedGroup?.payload.decision !== 'no-medication'
      if (shouldDraftNoMed) {
        edits.push({
          groupKind: 'medication-conclusion',
          ...(noMedGroup ? { groupId: noMedGroup.groupId } : {}),
          action: 'patch',
          operations: [
            { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
          ],
        })
      }

      if (edits.length > 0) {
        const saved = await controller.enqueueEdit(edits, {
          expectedRev: controller.changeset?.rev ?? 0,
        })
        latestNoteGroupRef.current = findOpenDraftGroup(saved, 'clinical-note')
      }
      setLocalEdits(prev => {
        const next = { ...prev }
        delete next.disposition
        delete next.followUp
        return next
      })
      onDocumentChange({
        ...latestWorkingDocumentRef.current,
        disposition: nextDisposition,
        followUp: nextFollowUp,
      })
      setMildClosureDialogOpen(false)
    } catch (error) {
      setEditError(error instanceof Error ? error : new Error(messages.serviceErrorDescription))
    } finally {
      setMildClosureApplying(false)
    }
  }, [
    controller,
    detail.medicationConclusion?.noMedication,
    flushEdits,
    hasActivePrescription,
    hasPrescriptionDraft,
    hasUnresolvedReturnedPrescription,
    locale,
    messages.serviceErrorDescription,
    onDocumentChange,
    readDoctorWrittenConclusionField,
    readOnly,
  ])

  const handleMildObservationClosureClick = useCallback(() => {
    const existingDisposition = readDoctorWrittenConclusionField('disposition')
    const existingFollowUp = readDoctorWrittenConclusionField('followUp')
    if (existingDisposition.trim().length > 0 || existingFollowUp.trim().length > 0) {
      setMildClosureDialogOpen(true)
      return
    }
    void applyMildObservationClosure('replace')
  }, [applyMildObservationClosure, readDoctorWrittenConclusionField])

  if (signedDocuments.length === 0 && !isInProgress) {
    return null
  }

  const isEditingSurface = signedDocuments.length === 0 || (allowRevision && revisionOpen)
  const showRevisionControls = signedDocuments.length > 0 && allowRevision && latestSignedDocument !== undefined
  const headingText = showRevisionControls
    ? (revisionOpen
      ? (zh ? '更新病历记录' : 'Update clinical document')
      : (zh ? '门诊病历已签署' : 'Signed clinical document'))
    : (zh ? '门诊病历' : messages.structuredClinicalDocument)
  const mutationPending = confirming || controller !== undefined
    && (controller.adoptMutation.isPending || controller.dismissMutation.isPending)

  const reportReview = (field: keyof ClinicalDocumentContent) => {
    if (!reportSummary || reportSummary.status === 'stale' || !needsReportReview(field)) return
    return reportReviewDecision(reportSummary, mergedDocument[field] ?? '', zh,
      text => handleFieldChange(field, text), () => jump('review'))
  }
  const renderSingleTrackEditor = () => (
    <div className="cm-emr-stage">
      <ClinicalDocumentPaperFrame
        clean={paperMode === 'clean'}
        detail={detail}
        locale={locale}
        messages={messages}
        paperMeta={paperMeta}
        paperRef={paperRef}
        revisionNumber={latestSignedDocument === undefined ? 1 : latestSignedDocument.revisionNumber + 1}
        signed={false}
        zoomPercent={zoomPercent}
      >
        <ClinicalRecordEditor
          detail={detail}
          diagnoses={paperDiagnoses}
          reportBaseline={detail.clinicalDocument?.requiresReportUpdate ? latestSignedDocument?.content : undefined}
          initial={!latestSignedDocument}
          content={mergedDocument}
          recordChanges={ambient.recordChanges}
          group={noteGroup}
          edits={localEdits}
          review={reportReview}
          reportSources={reportSummary?.sources}
          reportValue={reportValue}
          reportStale={reportSummary?.status === 'stale'}
          safeReportChoices={reports}
          reportDisabled={mutationPending || !!localEdits.auxiliaryExamination}
          onSubmitReportChoice={choice => void adopt([choice])}
          ambientFieldSource={(field, label, draftId) => (showSources ? ambient.fieldSource(field, label, draftId) : null)}
          origins={showSources ? { ...latestSignedDocument?.originSnapshot?.fieldOrigins, ...noteGroup?.fieldOrigins } : undefined}
          previsitImportBatch={latestSignedDocument === undefined ? activeImportBatch : undefined}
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
          mildObservationClosureAction={canShowMildObservationClosure ? (
            <div className="cm-emr-edit-only cm-emr-print-hide flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed bg-muted/20 px-2.5 py-1.5 font-sans text-xs">
              <span className="min-w-0 text-muted-foreground">
                {zh ? '轻症观察／健康咨询（无需开药）可一键填入居家观察与红旗预警模板并起草无需用药' : 'Mild observation / health counseling: draft safety-net advice and no-medication conclusion'}
              </span>
              <Button
                agentResponsibility
                data-mild-observation-closure=""
                disabled={readOnly || mutationPending || mildClosureApplying}
                onClick={handleMildObservationClosureClick}
                size="xs"
                type="button"
                variant="outline"
              >
                {zh ? '按轻症观察结案' : 'Mild observation closure'}
              </Button>
            </div>
          ) : null}
          pending={mutationPending}
          updates={updates}
        />
      </ClinicalDocumentPaperFrame>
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
      <div
        className={cn(
          'cm-emr-print-hide flex flex-col gap-1.5 py-0.5 text-xs',
          isEditingSurface ? '@min-[960px]/case-content:flex-row @min-[960px]/case-content:items-center @min-[960px]/case-content:justify-between' : 'flex-row flex-wrap items-center justify-between gap-x-3',
        )}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold whitespace-nowrap" id="structured-clinical-document-heading">{headingText}</h3>
            {ambient.toolbar}
          </div>
          {isEditingSurface ? (
            <div className="ms-auto flex flex-wrap items-center justify-end gap-1.5">
              {!readOnly && count > 0 && <Button agentResponsibility type="button" size="xs"
                disabled={!!editing || mutationPending || !!localEdits.auxiliaryExamination} onClick={() => void adopt(reports, pendingDrafts)}>
                <CheckIcon />{zh ? '全部采纳' : 'Adopt all'} {count}
              </Button>}
              {!readOnly && conflictCount > 0 && <Button size="xs" variant="ghost" className="rounded-full bg-warning/10 text-warning" onClick={() => jump('conflict')}>{zh ? '冲突' : 'Conflicts'} {conflictCount}</Button>}
              {!readOnly && reviewCount > 0 && <Button size="xs" variant="ghost" className="rounded-full bg-warning/10 text-warning" onClick={() => jump('review')}>{zh ? '待核对' : 'Review'} {reviewCount}</Button>}
              {!readOnly && <label className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Switch checked={showSources} onCheckedChange={setShowSources} />{zh ? '来源' : 'Sources'}
              </label>}
              {!readOnly && changesetContext?.onPreviewSign && <Button agentResponsibility type="button" size="xs" variant="outline"
                disabled={!!editing || mutationPending || changesetContext.previewSignDisabled} onClick={changesetContext.onPreviewSign}>
                <FileSignatureIcon />{zh ? '预览并签署' : 'Preview and sign'}
              </Button>}
              {showRevisionControls && isInProgress && hasPendingInProgressRevision ? (
                <Button
                  agentResponsibility
                  disabled={mutationPending}
                  onClick={() => { void handleDiscardNoteGroup() }}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '放弃修订草稿' : 'Discard revision draft'}
                </Button>
              ) : null}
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
          ) : null}
        </div>
        <div className="ms-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {isEditingSurface ? (
            <ToggleGroup
              aria-label={zh ? '病历视图模式' : 'Document view mode'}
              data-view-switch=""
              onValueChange={values => {
                const next = values[0]
                if (next === 'edit' || next === 'clean') setPaperMode(next)
              }}
              size="sm"
              spacing={0}
              value={[paperMode]}
              variant="outline"
            >
              <ToggleGroupItem className="h-6 gap-1 px-2 text-xs" value="edit">
                <PencilIcon aria-hidden="true" data-icon="inline-start" />
                {zh ? '编辑' : 'Edit'}
              </ToggleGroupItem>
              <ToggleGroupItem className="h-6 gap-1 px-2 text-xs" value="clean">
                <EyeIcon aria-hidden="true" data-icon="inline-start" />
                {zh ? '预览' : 'Preview'}
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          <ClinicalDocumentZoomControl locale={locale} onChange={setZoomPercent} value={zoomPercent} />
          <Button
            onClick={() => printPaperElement(paperRef.current)}
            size="xs"
            type="button"
            variant="outline"
          >
            <PrinterIcon aria-hidden="true" data-icon="inline-start" />
            {zh ? '打印病历' : 'Print record'}
          </Button>
          {showRevisionControls && !(defaultRevisionOpen || !!detail.clinicalDocument?.requiresReportUpdate || hasPendingInProgressRevision) ? (
            <Button
              onClick={() => setRevisionOpen(current => !current)}
              size="xs"
              type="button"
              variant="outline"
            >
              {isEditingSurface
                ? (zh ? '收起修订表单' : 'Collapse revision form')
                : (zh ? '修改病历' : 'Edit clinical document')}
            </Button>
          ) : null}
        </div>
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
          {review && <p className="whitespace-pre-wrap text-sm text-muted-foreground">
            {locale === 'zh-CN' ? '原稿' : 'Original'} · {String(review[1].baseGroup?.agentDrafts.find(draft => draft.draftId === staleId)?.value ?? baseDocument[review[0]] ?? '')}
          </p>}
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
              {!revisionOpen ? (
                signedPaper
              ) : isInProgress && !formalCorrectionMode ? (
                renderSingleTrackEditor()
              ) : (
                /* 完诊后纠错路径：待签批变更已关闭，沿用完诊纠错修订提交 */
                <ClinicalDocumentForm
                  clean={paperMode === 'clean'}
                  detail={detail}
                  diagnoses={paperDiagnoses}
                  historyRequirements={detail.clinicalHistory}
                  content={latestSignedDocument.content}
                  formName={messages.clinicalDocumentRevisionForm}
                  idPrefix={`clinical-document-revision-${latestSignedDocument.compositionId}`}
                  includeRevisionReason
                  key={`${detail.caseId}:${latestSignedDocument.compositionId}`}
                  locale={locale}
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
                  paperMeta={paperMeta}
                  paperRef={paperRef}
                  pending={actions.revise.pending}
                  pendingLabel={messages.revisingClinicalDocument}
                  revisionNumber={latestSignedDocument.revisionNumber + 1}
                  submitLabel={messages.submitClinicalDocumentRevision}
                  zoomPercent={zoomPercent}
                />
              )}

              <AlertDialog
                pending={actions.revise.pending}
                onOpenChange={open => {
                  if (!open) setRevisionPreview(undefined)
                }}
                open={revisionPreview !== undefined}
              >
                <AlertDialogContent className="w-[calc(100%-2rem)] data-[size=default]:max-w-4xl data-[size=default]:sm:max-w-4xl">
                  <AlertDialogHeader>
                    <AlertDialogTitle>{messages.confirmClinicalDocumentRevision}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {messages.clinicalDocumentRevisionDescription}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  {revisionPreview === undefined ? null : (
                    <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto text-sm">
                      <div className="rounded-md bg-muted/50 p-3">
                        <ClinicalDocumentPaperFrame
                          clean
                          detail={detail}
                          inDialog
                          locale={locale}
                          messages={messages}
                          paperMeta={paperMeta}
                          revisionNumber={latestSignedDocument.revisionNumber + 1}
                          signed={false}
                        >
                          <ClinicalDocumentContentView
                            content={revisionPreview.document}
                            detail={detail}
                            diagnoses={paperDiagnoses}
                            locale={locale}
                            messages={messages}
                          />
                        </ClinicalDocumentPaperFrame>
                      </div>
                      <div className="rounded-md border bg-muted/30 px-3 py-2">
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

          {signedDocuments.length < 2 ? null : <section aria-labelledby="signed-clinical-document-history-heading" className="cm-emr-print-hide flex min-w-0 flex-col gap-3 border-t pt-5" key={detail.caseId}>
            <h4 className="text-sm font-semibold" id="signed-clinical-document-history-heading">
              {messages.signedClinicalDocumentHistory}
            </h4>
            <ol className="flex min-w-0 flex-col gap-3">
              {signedDocuments.map(document => (
                <SignedDocumentHistoryItem
                  detail={detail}
                  diagnoses={paperDiagnoses}
                  document={document}
                  isLatest={document.documentId === latestSignedDocument?.documentId}
                  key={document.documentId}
                  locale={locale}
                  messages={messages}
                  paperMeta={paperMeta}
                />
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
      {mildClosureDialogOpen ? (
        <MildObservationClosureDialog
          applying={mildClosureApplying}
          locale={locale}
          messages={messages}
          onApply={mode => { void applyMildObservationClosure(mode) }}
          onOpenChange={setMildClosureDialogOpen}
          open={mildClosureDialogOpen}
        />
      ) : null}
      </RecordEditing.Provider>
    </section>
  )
}

type SignedClinicalDocumentRecord = NonNullable<DoctorCaseDetail['clinicalDocument']>['signed'][number]

function SignedDocumentHistoryItem({
  detail,
  diagnoses,
  document,
  isLatest,
  locale,
  messages,
  paperMeta,
}: {
  detail: DoctorCaseDetail
  diagnoses: readonly PaperDiagnosisEntry[]
  document: SignedClinicalDocumentRecord
  isLatest: boolean
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  paperMeta?: ClinicalDocumentPaperMeta | undefined
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [percent, setPercent] = useState<EmrPaperZoomPercent>(DEFAULT_EMR_PAPER_ZOOM)
  const paperRef = useRef<HTMLElement>(null)
  const zh = locale === 'zh-CN'
  return (
    <li className="min-w-0">
      <details className="group rounded-md border bg-card" open={expanded}>
        <summary
          className="flex cursor-pointer list-none items-start gap-3 rounded-md p-3 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
          onClick={event => {
            event.preventDefault()
            setExpanded(current => !current)
          }}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">
                {zh ? `第 ${document.revisionNumber} 次签署` : `Signed #${document.revisionNumber}`}
              </Badge>
              {isLatest
                ? <Badge variant="secondary">{zh ? '当前生效' : 'Current'}</Badge> : null}
              <time className="text-xs text-muted-foreground tabular-nums" dateTime={document.signedAt}>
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
          {expanded ? (
            <div className="cm-emr-print-hide flex flex-wrap items-center justify-end gap-2">
              <ClinicalDocumentZoomControl locale={locale} onChange={setPercent} value={percent} />
              <Button onClick={() => printPaperElement(paperRef.current)} size="xs" type="button" variant="outline">
                <PrinterIcon aria-hidden="true" data-icon="inline-start" />
                {zh ? '打印病历' : 'Print record'}
              </Button>
            </div>
          ) : null}
          <div className="cm-emr-stage">
            <ClinicalDocumentPaperFrame
              clean
              detail={detail}
              locale={locale}
              messages={messages}
              paperMeta={paperMeta}
              paperRef={paperRef}
              revisionNumber={document.revisionNumber}
              signed
              signedAt={document.signedAt}
              zoomPercent={percent}
            >
              <ClinicalDocumentContentView
                content={document.content}
                detail={detail}
                diagnoses={diagnoses}
                locale={locale}
                messages={messages}
              />
            </ClinicalDocumentPaperFrame>
          </div>
        </div>
      </details>
    </li>
  )
}

const paperStackClassName = 'flex flex-col gap-2'
const reproductiveGridClassName = 'cm-emr-repro-grid grid grid-cols-1 gap-2 @min-[540px]/emr-paper:grid-cols-2'

function applicableHistory(policy: ClinicalHistoryRequirements | undefined) {
  return policy?.reason !== 'non-female' && policy?.reason !== 'under-ten'
}

function hasReproductiveHistoryContent(content: Pick<ClinicalDocumentContent, 'menstrualHistory' | 'obstetricHistory'>): boolean {
  return Boolean(content.menstrualHistory?.trim() || content.obstetricHistory?.trim())
}

function isReproductiveHistoryRequired(
  historyRequirements: ClinicalHistoryRequirements | undefined,
  field: 'menstrualHistory' | 'obstetricHistory',
): boolean {
  return (historyRequirements?.requiredFields ?? []).includes(field)
}

function ClinicalFieldLabel({ htmlFor, label, locale, muted = false, required }: {
  htmlFor: string
  label: string
  locale: WorkspaceLocale
  muted?: boolean | undefined
  required: boolean
}): React.JSX.Element {
  return (
    <div className="cm-emr-label-col inline-flex items-baseline gap-0.5">
      <FieldLabel className={cn('pe-0! font-bold text-foreground', muted && 'font-normal text-muted-foreground')} htmlFor={htmlFor}>{label}</FieldLabel>
      {required ? (
        <span aria-hidden="true" data-required-indicator="" className="font-sans text-sm leading-none font-medium text-destructive select-none">
          *
        </span>
      ) : null}
      <span aria-hidden="true" className={cn(muted && 'text-muted-foreground')}>{locale === 'zh-CN' ? '：' : ': '}</span>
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
  if (!collapsible) return <div className={gridClassName}>{children(null)}</div>
  const collapseAction = isOpen && !hasContent ? (
    <Button
      aria-expanded={true}
      className="cm-emr-edit-only -my-1 font-sans text-muted-foreground"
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
        'min-w-0',
        !isOpen && 'cm-emr-edit-only rounded-md border border-dashed bg-muted/20 font-sans',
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
          className="h-auto w-full justify-between gap-3 rounded-md border border-transparent px-3 py-1.5 text-left font-normal hover:bg-muted/45"
        >
          <span className="min-w-0 text-xs font-medium text-muted-foreground">{messages.reproductiveHistoryGroup}</span>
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
  multiline: boolean
}

function ClinicalRecordEditor({
  detail,
  diagnoses,
  reportBaseline,
  initial,
  origins, group, edits, review, recordChanges, previsitImportBatch,
  reportSources,
  reportValue,
  reportStale,
  safeReportChoices,
  reportDisabled,
  onSubmitReportChoice,
  ambientFieldSource,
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
  mildObservationClosureAction,
  pending,
  updates,
  historyRequirements,
}: {
  detail: DoctorCaseDetail
  diagnoses: readonly PaperDiagnosisEntry[]
  reportBaseline: ClinicalDocumentContent | undefined
  initial: boolean
  group: ClinicalChangesetGroupView | undefined
  recordChanges: ReturnType<typeof useAmbientRecordControls>['recordChanges']
  edits: Partial<Record<keyof ClinicalDocumentContent, PendingFieldEdit>>
  review(field: keyof ClinicalDocumentContent): ReturnType<typeof reportReviewDecision> | undefined
  origins: ClinicalChangesetGroupView['fieldOrigins']
  previsitImportBatch?: PrevisitImportBatch | undefined
  reportSources: ClinicalNoteReportSummary['sources'] | undefined
  reportValue: string
  reportStale: boolean
  safeReportChoices: readonly ReportChoice[]
  reportDisabled: boolean
  onSubmitReportChoice: (choice: ReportChoice) => void
  ambientFieldSource: (field: keyof ClinicalDocumentContent, label: string, draftId?: string) => ReactNode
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
  mildObservationClosureAction?: ReactNode
  pending: boolean
  updates: ClinicalDocumentUpdates | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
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
    { field: 'chiefComplaint', label: messages.chiefComplaint, multiline: false },
    { field: 'historyOfPresentIllness', label: messages.historyOfPresentIllness, multiline: true },
    { field: 'priorMedicalHistory', label: messages.priorMedicalHistory, multiline: true },
    { field: 'familyHistory', label: messages.familyHistory, multiline: true },
    { field: 'allergyHistory', label: messages.allergyHistory, multiline: true },
  ]
  const reproductiveFields: EditorFieldSpec[] = applicableHistory(historyRequirements) || hasReproductiveHistoryContent(content) ? [
    { field: 'menstrualHistory', label: messages.menstrualHistory, multiline: true },
    { field: 'obstetricHistory', label: messages.obstetricHistory, multiline: true },
  ] : []
  const examFields: EditorFieldSpec[] = [
    { field: 'physicalExamination', label: messages.physicalExamination, multiline: true },
    { field: 'auxiliaryExamination', label: messages.auxiliaryExamination, multiline: true },
  ]
  const conclusionFields: EditorFieldSpec[] = [
    { field: 'assessment', label: messages.assessment, multiline: true },
    { field: 'disposition', label: messages.disposition, multiline: true },
    { field: 'followUp', label: messages.followUp, multiline: true },
  ]
  const renderField = ({ field, label, multiline }: EditorFieldSpec, collapseAction: ReactNode = null) => {
    const id = `${idPrefix}-${field}`
    const value = content[field] ?? ''
    const reproductiveHistory = field === 'menstrualHistory' || field === 'obstetricHistory'
    const optional = (initial && (field === 'disposition' || field === 'followUp'))
      || field === 'familyHistory' || field === 'allergyHistory'
      || reproductiveHistory && !isReproductiveHistoryRequired(historyRequirements, field)
    const fieldPath = clinicalDocumentFieldToChangesetPath(field)
    const fieldReview = review(field)
    const resolution = resolutions.get(field)!
    const needsUpdate = reportBaseline && (field === 'assessment' || field === 'disposition' || field === 'followUp')
      && (resolution.mode === 'fill' || !value.trim() || reportBaseline[field].trim() === value.trim())
    const maxLength = noteFieldLimit(fieldPath)
    const origin = origins?.[fieldPath]
    const assistant = origin && origin.adoptionMode !== 'manual'
    const edited = origin?.adoptionMode === 'ai-edited'
    const reportLines = field === 'auxiliaryExamination' && resolution.mode === 'none'
      ? pendingReportSources(group?.reportSummary, value).flatMap(source => source.previousReports?.map(old => old.line) ?? [])
      : []
    const remaining = value.split('\n').filter(line => !reportLines.includes(line.trim())).join('\n')
    const activeFillDraftId = resolution.mode === 'fill' ? resolution.draft.draftId : undefined
    const printValue = resolution.mode === 'fill' && edits[field] === undefined ? '' : value
    const hasMetaRow = Boolean(needsUpdate || updates?.fields[field] !== undefined)

    return (
      <Field key={field} data-clinical-document-field={field} className="cm-emr-row gap-1!">
        <div className="cm-emr-row-layout flex flex-col gap-1 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
          <ClinicalFieldLabel
            htmlFor={id}
            label={label}
            locale={locale}
            muted={reproductiveHistory && historyRequirements?.showByDefault === false}
            required={!optional}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {hasMetaRow ? (
              <div className="cm-emr-edit-only cm-emr-print-hide flex flex-wrap items-center gap-1.5 font-sans">
                {needsUpdate ? (
                  <Button
                    aria-label={zh ? `${label}复签需更新` : `Update ${label} to sign`}
                    className="h-auto p-0 text-warning"
                    onClick={() => document.getElementById(id)?.focus()}
                    size="xs"
                    type="button"
                    variant="link"
                  >
                    {zh ? '复签需更新' : 'Update to sign'}
                  </Button>
                ) : null}
                {updates?.fields[field] === undefined ? null : (
                  <span className="clinical-document-update-label" role="status">{messages.clinicalDocumentFieldUpdated}</span>
                )}
              </div>
            ) : null}
            {field === 'physicalExamination' && !hasLeadingVitalsText(value) ? (
              <ClinicalDocumentPaperVitalsStrip detail={detail} locale={locale} />
            ) : null}
            <div className="cm-emr-island" data-print-value={printValue}>
              <span aria-hidden="true" className="cm-emr-island-bracket">[</span>
              <div className="min-w-0 flex-1">
                <RecordDraftField
                  change={resolution.mode === 'none' ? undefined : recordChanges.find(item => item.draftId === resolution.draft.draftId)}
                  group={edits[field] ? undefined : group}
                  review={fieldReview}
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
                            className="cm-emr-island-control field-sizing-content w-full resize-none"
                            data-dictation-case={caseId}
                            disabled={disabled}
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
                            className="cm-emr-island-control h-8 w-full"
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
                {resolution.mode !== 'none' && fieldReview && (
                  <RecordSuggestionRow decision={fieldReview} zh={zh} disabled={disabled || pending} />
                )}
                {field === 'auxiliaryExamination' && reportSources?.map(item => (
                  <ReportSuggestion
                    batchEligible={safeReportChoices.some(choice => choice.reportId === item.reportId && choice.version === item.version)}
                    disabled={reportDisabled}
                    key={item.reportId + '/' + item.version}
                    manualEdit={() => document.getElementById(id)?.focus()}
                    source={item}
                    stale={reportStale}
                    submit={onSubmitReportChoice}
                    value={reportValue}
                    zh={zh}
                  />
                ))}
              </div>
              {collapseAction !== null ? (
                <span className="cm-emr-edit-only cm-emr-print-hide self-center font-sans">{collapseAction}</span>
              ) : null}
              <span aria-hidden="true" className="cm-emr-island-bracket">]</span>
            </div>
            {assistant ? (
              <span className="cm-emr-edit-only cm-emr-print-hide font-sans text-xs text-muted-foreground" title={origin.rationale}>
                {zh ? (edited ? '基于助手修改' : '采纳助手') : (edited ? 'Edited from assistant' : 'Assistant accepted')}
              </span>
            ) : null}
            {(() => {
              const importedRecord = previsitImportBatch?.fields[field as PrevisitImportableField]
              if (!importedRecord) return null
              const untouched = value === importedRecord.importedValue
              const firstQuote = importedRecord.citations[0]?.quote
              return (
                <div
                  className="cm-emr-edit-only cm-emr-print-hide mt-1 flex flex-wrap items-center gap-1.5 font-sans text-xs"
                  data-previsit-import-field-status={untouched ? 'self-reported-unverified' : 'doctor-edited'}
                >
                  <Badge
                    variant={untouched ? 'warning' : 'info'}
                    className="px-1.5 py-0 text-[11px] font-normal"
                  >
                    {untouched
                      ? (zh ? '患者自述导入（待医生核对）' : 'Self-reported import (pending review)')
                      : (zh ? '医生已修改（待签署）' : 'Edited by doctor (pending sign)')}
                  </Badge>
                  {untouched && firstQuote ? (
                    <span className="max-w-full truncate text-muted-foreground" title={firstQuote}>
                      {zh ? `出处：“${firstQuote}”` : `Quote: "${firstQuote}"`}
                    </span>
                  ) : null}
                </div>
              )
            })()}
            {(() => {
              const activeDraftId = resolution.mode === 'none' ? undefined : resolution.draft.draftId
              const sourceNode = ambientFieldSource(field, label, activeDraftId)
              return sourceNode ? (
                <div className="cm-emr-edit-only cm-emr-print-hide font-sans">{sourceNode}</div>
              ) : null
            })()}
            {field === 'physicalExamination' ? (
              <div className="cm-emr-edit-only cm-emr-print-hide font-sans">
                <PhysicalExamMeasurementsDraftList
                  disabled={disabled}
                  drafts={measurementDrafts}
                  locale={locale}
                  onAdopt={onAdoptFill}
                  onDismiss={onDismissDraft}
                  pending={pending}
                />
              </div>
            ) : null}
          </div>
        </div>
      </Field>
    )
  }

  const folded: EditorFieldSpec[] = []
  const mapFieldSpec = (spec: EditorFieldSpec) => {
    const { field, label } = spec
    const optional = field === 'familyHistory' || ((field === 'menstrualHistory' || field === 'obstetricHistory')
      && !isReproductiveHistoryRequired(historyRequirements, field))
    if (!optional || content[field]?.trim() || resolutions.get(field)?.mode !== 'none' || disabled) return renderField(spec)
    if (!expanded.has(field)) {
      folded.push(spec)
      return null
    }
    return renderField(spec, (
      <Button
        aria-label={zh ? '收起' + label : 'Collapse ' + label}
        onClick={() => toggle(field, false)}
        size="xs"
        type="button"
        variant="ghost"
      >
        <ChevronUpIcon aria-hidden="true" />
      </Button>
    ))
  }

  const renderedLeading = leadingFields.map(mapFieldSpec)
  const renderedReproductive = reproductiveFields.map(mapFieldSpec)
  const renderedExam = examFields.map(mapFieldSpec)
  const renderedAssessment = mapFieldSpec(conclusionFields[0]!)
  const renderedDispositionAndFollowUp = conclusionFields.slice(1).map(mapFieldSpec)

  return (
    <FieldGroup className={paperStackClassName}>
      {renderedLeading}
      {renderedReproductive}
      {renderedExam}
      <ClinicalDocumentPaperDiagnosisSection diagnoses={diagnoses} locale={locale} />
      {renderedAssessment}
      {mildObservationClosureAction}
      {renderedDispositionAndFollowUp}
      {folded.length > 0 && (
        <div className="cm-emr-edit-only cm-emr-print-hide flex flex-wrap gap-1 pt-1 font-sans text-muted-foreground">
          {folded.map(({ field, label }) => (
            <Button
              id={`${idPrefix}-${field}-expand`}
              key={field}
              onClick={() => toggle(field, true)}
              size="xs"
              type="button"
              variant="ghost"
            >
              <PlusIcon aria-hidden="true" />
              {label}
            </Button>
          ))}
        </div>
      )}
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
  clean = false,
  detail,
  diagnoses,
  historyRequirements,
  content,
  formName,
  idPrefix,
  includeRevisionReason = false,
  locale,
  messages,
  onSubmit,
  paperMeta,
  paperRef,
  pending,
  pendingLabel,
  revisionNumber,
  submitLabel,
  zoomPercent = DEFAULT_EMR_PAPER_ZOOM,
}: {
  clean?: boolean | undefined
  detail: DoctorCaseDetail
  diagnoses: readonly PaperDiagnosisEntry[]
  historyRequirements: ClinicalHistoryRequirements | undefined
  content: ClinicalDocumentContent
  formName: string
  idPrefix: string
  includeRevisionReason?: boolean
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onSubmit: (document: ClinicalDocumentContent, reason: string) => void
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  paperRef?: React.Ref<HTMLElement> | undefined
  pending: boolean
  pendingLabel: string
  revisionNumber?: number | undefined
  submitLabel: string
  zoomPercent?: EmrPaperZoomPercent | undefined
}): React.JSX.Element {
  const formRef = useRef<HTMLFormElement>(null)
  const [reasonText, setReasonText] = useState('')
  const [reproductiveDraft, setReproductiveDraft] = useState(() => ({
    menstrualHistory: content.menstrualHistory ?? '',
    obstetricHistory: content.obstetricHistory ?? '',
  }))
  const [physicalExamValue, setPhysicalExamValue] = useState(() => content.physicalExamination ?? '')
  const renderRevisionRow = (
    field: keyof ClinicalDocumentContent,
    idSuffix: string,
    label: string,
    options: {
      maxLength: number
      minLength?: number | undefined
      required: boolean
      muted?: boolean | undefined
      trailing?: ReactNode
      onValueChange?: ((value: string) => void) | undefined
    },
  ) => {
    const id = `${idPrefix}-${idSuffix}`
    const defaultVal = content[field] ?? ''
    const isReproductive = field === 'menstrualHistory' || field === 'obstetricHistory'
    return (
      <Field key={field} data-clinical-document-field={field} className="cm-emr-row gap-1!">
        <div className={cn('flex flex-col gap-1', !isReproductive && 'cm-emr-row-layout @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5')}>
          {isReproductive ? (
            <div className="flex min-h-6 items-center justify-between gap-2">
              <ClinicalFieldLabel
                htmlFor={id}
                label={label}
                locale={locale}
                muted={options.muted}
                required={options.required}
              />
              {options.trailing}
            </div>
          ) : (
            <ClinicalFieldLabel
              htmlFor={id}
              label={label}
              locale={locale}
              muted={options.muted}
              required={options.required}
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {field === 'physicalExamination' && !hasLeadingVitalsText(physicalExamValue) ? (
              <ClinicalDocumentPaperVitalsStrip detail={detail} locale={locale} />
            ) : null}
            <div className="cm-emr-island" data-print-value={defaultVal}>
              <span aria-hidden="true" className="cm-emr-island-bracket">[</span>
              <Textarea
                className="cm-emr-island-control field-sizing-content w-full flex-1 resize-none"
                defaultValue={defaultVal}
                id={id}
                maxLength={options.maxLength}
                minLength={options.minLength}
                name={field}
                onChange={event => {
                  const nextVal = event.currentTarget.value
                  event.currentTarget.closest<HTMLElement>('.cm-emr-island')?.setAttribute('data-print-value', nextVal)
                  if (field === 'physicalExamination') setPhysicalExamValue(nextVal)
                  options.onValueChange?.(nextVal)
                }}
                required={options.required}
              />
              <span aria-hidden="true" className="cm-emr-island-bracket">]</span>
            </div>
          </div>
        </div>
      </Field>
    )
  }

  return (
    <form
      aria-label={formName}
      className="flex flex-col gap-3"
      ref={formRef}
      onSubmit={event => {
        event.preventDefault()
        const { document, reason } = readFormDocument(event.currentTarget)
        onSubmit(document, reason)
      }}
    >
      <div className="cm-emr-stage">
        <ClinicalDocumentPaperFrame
          clean={clean}
          detail={detail}
          locale={locale}
          messages={messages}
          paperMeta={paperMeta}
          paperRef={paperRef}
          revisionNumber={revisionNumber}
          signed={false}
          zoomPercent={zoomPercent}
        >
          <FieldGroup className={paperStackClassName}>
            {renderRevisionRow('chiefComplaint', 'chief-complaint', messages.chiefComplaint, { maxLength: 1_000, minLength: 2, required: true })}
            {renderRevisionRow('historyOfPresentIllness', 'history', messages.historyOfPresentIllness, { maxLength: 5_000, minLength: 2, required: true })}
            {renderRevisionRow('priorMedicalHistory', 'prior-history', messages.priorMedicalHistory, { maxLength: 4_000, minLength: 2, required: true })}
            {renderRevisionRow('familyHistory', 'familyHistory', messages.familyHistory, { maxLength: 4_000, required: false })}
            {renderRevisionRow('allergyHistory', 'allergyHistory', messages.allergyHistory, { maxLength: 4_000, required: false })}
            {(applicableHistory(historyRequirements) || hasReproductiveHistoryContent(content)) && (
              <ReproductiveHistoryGroup
                key={`${idPrefix}-reproductive`}
                collapsible={historyRequirements?.showByDefault === false}
                disabled={pending}
                gridClassName={reproductiveGridClassName}
                hasContent={hasReproductiveHistoryContent(reproductiveDraft)}
                messages={messages}
              >
                {collapseAction => (['menstrualHistory', 'obstetricHistory'] as const).map(field => renderRevisionRow(
                  field,
                  field,
                  messages[field],
                  {
                    maxLength: 4_000,
                    required: isReproductiveHistoryRequired(historyRequirements, field),
                    muted: historyRequirements?.showByDefault === false,
                    trailing: field === 'obstetricHistory' ? collapseAction : null,
                    onValueChange: value => setReproductiveDraft(current => ({ ...current, [field]: value })),
                  },
                ))}
              </ReproductiveHistoryGroup>
            )}
            {renderRevisionRow('physicalExamination', 'examination', messages.physicalExamination, { maxLength: 4_000, minLength: 2, required: true })}
            {renderRevisionRow('auxiliaryExamination', 'auxiliary', messages.auxiliaryExamination, { maxLength: 4_000, minLength: 2, required: true })}
            <ClinicalDocumentPaperDiagnosisSection diagnoses={diagnoses} locale={locale} />
            {renderRevisionRow('assessment', 'assessment', messages.assessment, { maxLength: 4_000, minLength: 2, required: true })}
            {renderRevisionRow('disposition', 'disposition', messages.disposition, { maxLength: 4_000, minLength: 2, required: true })}
            {renderRevisionRow('followUp', 'follow-up', messages.followUp, { maxLength: 4_000, minLength: 2, required: true })}
          </FieldGroup>
        </ClinicalDocumentPaperFrame>
      </div>
      {includeRevisionReason ? (
        <Field className="cm-emr-print-hide flex flex-col gap-1.5 rounded-md border border-warning/40 bg-warning/10 p-3 font-sans">
          <ClinicalFieldLabel htmlFor={`${idPrefix}-reason`} label={messages.revisionReason} locale={locale} required />
          <Textarea
            className="bg-card"
            id={`${idPrefix}-reason`}
            maxLength={500}
            minLength={2}
            name="revisionReason"
            onChange={event => setReasonText(event.currentTarget.value)}
            required
          />
        </Field>
      ) : null}
      <div className="cm-emr-print-hide flex flex-wrap justify-end gap-2">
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
    </form>
  )
}

export function ClinicalDocumentContentView({
  content,
  detail,
  diagnoses,
  locale = 'zh-CN',
  messages,
  verifiedImportedFields,
}: {
  content: ClinicalDocumentContent
  detail?: DoctorCaseDetail | undefined
  diagnoses?: readonly PaperDiagnosisEntry[] | undefined
  locale?: WorkspaceLocale | undefined
  messages: ReturnType<typeof getWorkspaceMessages>
  verifiedImportedFields?: ReadonlySet<PrevisitImportableField> | undefined
}): React.JSX.Element {
  const resolvedDiagnoses = diagnoses ?? extractPaperDiagnoses(detail, undefined, locale)
  return (
    <ClinicalDocumentPaperContentBody
      content={content}
      detail={detail}
      diagnoses={resolvedDiagnoses}
      locale={locale}
      messages={messages}
      showEmptyDiagnosis={detail !== undefined}
      verifiedImportedFields={verifiedImportedFields}
    />
  )
}
