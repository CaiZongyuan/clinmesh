import type {
  AmbientClinicalDocumentFieldKey,
  AmbientFieldProvenance,
} from '@clinmesh/contracts/agent-sessions'
import {
  clinicalDocumentFieldSchema,
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type ClinicalHistoryRequirements,
  type DoctorCaseDetail,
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
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  ClipboardPenIcon,
  EyeIcon,
  FileSignatureIcon,
  ListPlusIcon,
  PencilIcon,
  PrinterIcon,
  RefreshCwIcon,
  SparklesIcon,
  Undo2Icon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import {
  useCaseAmbientState,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { hasClinicalDocumentContentDifference } from './clinical-document-content.ts'
import {
  ClinicalDocumentPaperDiagnosisSection,
  ClinicalDocumentPaperFrame,
  ClinicalDocumentPaperVitalsStrip,
  ClinicalDocumentZoomControl,
  DEFAULT_EMR_PAPER_ZOOM,
  extractPaperDiagnoses,
  formatPaperDiagnosisLine,
  hasLeadingVitalsText,
  InsertDiagnosisDialog,
  resolvePaperPhysicalExamDisplay,
  type ClinicalDocumentPaperMeta,
  type EmrPaperZoomPercent,
  type PaperDiagnosisEntry,
} from './clinical-document-paper.tsx'
import { ClinicalDocumentUpdateControl, type ClinicalDocumentUpdates } from './clinical-document-updates.tsx'
import { ClinicalVisitKindControl, type ClinicalVisitKindAction } from './clinical-visit-kind-control.tsx'
import { DoctorDraftField as Field } from './doctor-draft-fields.tsx'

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

function appendDiagnosesToAssessment(
  currentAssessment: string,
  selected: readonly PaperDiagnosisEntry[],
  locale: WorkspaceLocale,
): string {
  if (selected.length === 0) return currentAssessment
  const heading = locale === 'zh-CN' ? '临床诊断：' : 'Clinical diagnoses:'
  const lines = selected.map((entry, index) => formatPaperDiagnosisLine(entry, index, locale)).join('\n')
  const block = `${heading}\n${lines}`
  const trimmed = currentAssessment.trim()
  return trimmed.length === 0 ? block : `${trimmed}\n${block}`
}

export function ClinicalDocumentPage({
  actions,
  allowRevision,
  detail,
  diagnosisCatalog,
  updates,
  elementId,
  locale,
  messages,
  onDocumentChange,
  onOpenDiagnosis,
  onRevertAmbientField,
  paperMeta,
  workingDocument,
  hideInlineActions = false,
  defaultRevisionOpen = true,
  openRevisionRequest = 0,
}: {
  actions: ClinicalDocumentPageActions
  allowRevision: boolean
  detail: DoctorCaseDetail
  diagnosisCatalog?: ClinicalCatalog['diagnoses'] | undefined
  updates?: ClinicalDocumentUpdates | undefined
  elementId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onDocumentChange: (document: ClinicalDocumentContent) => void
  onOpenDiagnosis?: (() => void) | undefined
  onRevertAmbientField?: ((field: AmbientClinicalDocumentFieldKey, previousValue: string, updatedAt?: string) => void) | undefined
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  workingDocument: ClinicalDocumentContent
  hideInlineActions?: boolean | undefined
  defaultRevisionOpen?: boolean | undefined
  openRevisionRequest?: number | undefined
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const signedDocuments = (detail.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)
  const latestSignedDocument = signedDocuments[0]
  const serverRevisionDraft = detail.encounter.status === 'in-progress'
    && detail.clinicalDocument?.draft !== undefined
    && latestSignedDocument !== undefined
    && hasClinicalDocumentContentDifference(detail.clinicalDocument.draft, latestSignedDocument.content)
    ? detail.clinicalDocument.draft
    : undefined
  const localRevisionDraft = detail.encounter.status === 'in-progress'
    && actions.save !== undefined
    && latestSignedDocument !== undefined
    && hasClinicalDocumentContentDifference(workingDocument, latestSignedDocument.content)
    ? workingDocument
    : undefined
  const activeRevisionDraft = localRevisionDraft ?? serverRevisionDraft
  const hasPendingRevisionDraft = activeRevisionDraft !== undefined
  const revisedFields = useMemo(() => {
    if (latestSignedDocument === undefined || activeRevisionDraft === undefined) return new Set<keyof ClinicalDocumentContent>()
    return new Set(
      clinicalDocumentFieldSchema.options.filter(
        field => (activeRevisionDraft[field] ?? '').trim() !== (latestSignedDocument.content[field] ?? '').trim(),
      ),
    )
  }, [activeRevisionDraft, latestSignedDocument])
  const revisedFieldCount = revisedFields.size
  const showPendingRevisionAlert = signedDocuments.length > 0 && allowRevision && latestSignedDocument !== undefined && hasPendingRevisionDraft
  const showRevisionSavedAlert = !showPendingRevisionAlert && signedDocuments.length > 0 && actions.revise.success
  const showInitialSignedAlert = !showPendingRevisionAlert && !showRevisionSavedAlert && actions.sign.success
  const [revisionPreview, setRevisionPreview] = useState<ClinicalDocumentRevisionInput & { previewedAt: string }>()
  const [revisionOpen, setRevisionOpen] = useState(defaultRevisionOpen || hasPendingRevisionDraft || openRevisionRequest > 0)
  const [paperMode, setPaperMode] = useState<'edit' | 'clean'>('edit')
  const [zoomPercent, setZoomPercent] = useState<EmrPaperZoomPercent>(DEFAULT_EMR_PAPER_ZOOM)
  const [insertDiagnosisOpen, setInsertDiagnosisOpen] = useState(false)
  const revisionInsertHandlerRef = useRef<((selected: PaperDiagnosisEntry[]) => void) | null>(null)
  const [signPreviewTimestamp, setSignPreviewTimestamp] = useState<string>()
  const currentPreviewId = actions.prepareSign.data?.previewId
  const revisionPreviewRef = useRef(revisionPreview)
  revisionPreviewRef.current = revisionPreview
  const lastSignedMetaRef = useRef<{ caseId: string; revisionNumber: number; documentId: string | undefined }>({
    caseId: detail.caseId,
    revisionNumber: latestSignedDocument?.revisionNumber ?? 0,
    documentId: latestSignedDocument?.documentId,
  })
  useEffect(() => {
    setSignPreviewTimestamp(currentPreviewId === undefined ? undefined : new Date().toISOString())
  }, [currentPreviewId])
  useEffect(() => {
    if (defaultRevisionOpen || hasPendingRevisionDraft) setRevisionOpen(true)
  }, [defaultRevisionOpen, hasPendingRevisionDraft])
  // Auto-exit revision editing mode once a newly signed revision lands (via manual submit OR AI approval card),
  // while preserving an open confirmation dialog so its previewed source version still goes through server conflict validation.
  useEffect(() => {
    const prev = lastSignedMetaRef.current
    const nextRevisionNumber = latestSignedDocument?.revisionNumber ?? 0
    const nextDocumentId = latestSignedDocument?.documentId
    lastSignedMetaRef.current = {
      caseId: detail.caseId,
      revisionNumber: nextRevisionNumber,
      documentId: nextDocumentId,
    }
    if (
      prev.caseId === detail.caseId
      && (nextRevisionNumber > prev.revisionNumber
        || (nextDocumentId !== undefined && prev.documentId !== undefined && nextDocumentId !== prev.documentId))
      && !defaultRevisionOpen
      && serverRevisionDraft === undefined
      && revisionPreviewRef.current === undefined
    ) {
      setRevisionOpen(false)
    }
  }, [defaultRevisionOpen, detail.caseId, latestSignedDocument?.documentId, latestSignedDocument?.revisionNumber, serverRevisionDraft])
  useEffect(() => {
    if (openRevisionRequest > 0) setRevisionOpen(true)
  }, [openRevisionRequest])
  useEffect(() => {
    setPaperMode('edit')
    setInsertDiagnosisOpen(false)
    setRevisionPreview(undefined)
    setRevisionOpen(defaultRevisionOpen || hasPendingRevisionDraft || openRevisionRequest > 0)
  }, [detail.caseId])
  const root = useRef<HTMLElement>(null)
  const { fieldProvenance } = useCaseAmbientState(detail.caseId)
  const flashingField = useConsultationAmbientStore(state => state.flashingFieldByCaseId[detail.caseId] ?? null)
  const paperDiagnoses = useMemo(
    () => extractPaperDiagnoses(detail, diagnosisCatalog, locale),
    [detail, diagnosisCatalog, locale],
  )

  if (
    signedDocuments.length === 0
    && detail.encounter.status !== 'in-progress'
  ) {
    return null
  }

  const currentPreview = actions.prepareSign.data
  const preparing = currentPreview !== undefined || actions.prepareSign.pending
  const cancelPending = actions.cancelSign?.pending === true
  const isEditingSurface = signedDocuments.length === 0 || (allowRevision && revisionOpen)

  const scrollToRevisedField = () => {
    root.current?.querySelector<HTMLElement>('[data-clinical-document-revised="true"]')?.scrollIntoView?.({
      behavior: 'smooth',
      block: 'center',
    })
  }

  const handleInsertDiagnoses = (selected: PaperDiagnosisEntry[]) => {
    if (signedDocuments.length > 0 && revisionOpen && revisionInsertHandlerRef.current !== null) {
      revisionInsertHandlerRef.current(selected)
      return
    }
    const nextAssessment = appendDiagnosesToAssessment(workingDocument.assessment, selected, locale)
    onDocumentChange({ ...workingDocument, assessment: nextAssessment })
  }

  return (
    <section
      aria-labelledby="structured-clinical-document-heading"
      className="flex min-w-0 flex-col gap-3"
      id={elementId}
      ref={root}
      tabIndex={-1}
    >
      {/* 极简病历工具条：状态、初复诊、编辑/清洁预览切换、插入诊断、缩放与打印 */}
      <div className="cm-emr-print-hide flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold" id="structured-clinical-document-heading">
            {messages.structuredClinicalDocument}
          </h3>
          {signedDocuments.length > 0 ? (
            revisionOpen && allowRevision ? (
              <Badge variant="warning">
                {zh ? `修订中 · 基于第 ${latestSignedDocument?.revisionNumber ?? signedDocuments.length} 版` : `Revising v${latestSignedDocument?.revisionNumber ?? signedDocuments.length}`}
              </Badge>
            ) : (
              <Badge className="border-success/40 bg-success/10 text-success" variant="outline">
                {zh ? `已签署 · 第 ${latestSignedDocument?.revisionNumber ?? signedDocuments.length} 版` : `Signed v${latestSignedDocument?.revisionNumber ?? signedDocuments.length}`}
              </Badge>
            )
          ) : (
            <Badge className="border-info/40 bg-info/10 text-info" variant="outline">
              {zh ? '草稿' : 'Draft'}
            </Badge>
          )}
          <ClinicalVisitKindControl key={detail.caseId} context={detail.clinicalHistory} action={actions.confirmVisitKind} messages={messages} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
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
                {zh ? '编辑模式' : 'Edit'}
              </ToggleGroupItem>
              <ToggleGroupItem className="h-6 gap-1 px-2 text-xs" value="clean">
                <EyeIcon aria-hidden="true" data-icon="inline-start" />
                {zh ? '清洁预览' : 'Clean view'}
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          {isEditingSurface && paperDiagnoses.length > 0 ? (
            <Button onClick={() => setInsertDiagnosisOpen(true)} size="xs" type="button" variant="outline">
              <ListPlusIcon aria-hidden="true" data-icon="inline-start" />
              {zh ? '插入诊断' : 'Insert diagnoses'}
            </Button>
          ) : null}
          {signedDocuments.length > 0 && allowRevision && !defaultRevisionOpen && !hasPendingRevisionDraft ? (
            <Button
              onClick={() => setRevisionOpen(current => !current)}
              size="xs"
              type="button"
              variant="outline"
            >
              {revisionOpen
                ? (zh ? '收起修订表单' : 'Collapse revision form')
                : (zh ? '修改病历' : 'Edit clinical document')}
            </Button>
          ) : null}
          <ClinicalDocumentZoomControl
            locale={locale}
            onChange={setZoomPercent}
            value={zoomPercent}
          />
          <Button
            onClick={() => {
              if (typeof window !== 'undefined' && typeof window.print === 'function') window.print()
            }}
            size="xs"
            type="button"
            variant="outline"
          >
            <PrinterIcon aria-hidden="true" data-icon="inline-start" />
            {zh ? '打印' : 'Print'}
          </Button>
        </div>
      </div>

      {actions.save?.error == null ? null : (
        <ErrorAlert
          message={getWorkspaceErrorMessage(actions.save.error, messages)}
          title={messages.saveClinicalDocumentDraft}
        />
      )}
      {!hideInlineActions && actions.save?.success && !actions.save.hasUnsavedChanges ? (
        <p role="status" className="text-sm text-muted-foreground">{messages.clinicalDocumentDraftSaved}</p>
      ) : null}
      {showPendingRevisionAlert ? (
        <Alert className="cm-emr-print-hide border-warning/50 bg-warning/10">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '存在待签署的病历修订草稿' : 'Pending clinical document revision draft'}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {zh
                ? `已签署第 ${latestSignedDocument.revisionNumber} 版病历；当前修订草稿有 ${revisedFieldCount} 项变更，完诊前须填写修订原因并提交病历修订签名，或放弃本次修订草稿以恢复至最近生效病历。`
                : `Signed v${latestSignedDocument.revisionNumber}; ${revisedFieldCount} field(s) differ from the signed record. Submit a signed clinical document revision with a reason, or discard the revision draft before completing the encounter.`}
            </span>
            <Button onClick={scrollToRevisedField} size="xs" type="button" variant="outline">
              {zh ? '定位变更项' : 'Jump to change'}
            </Button>
          </AlertDescription>
        </Alert>
      ) : showRevisionSavedAlert ? (
        <Alert className="cm-emr-print-hide border-success/40 bg-success/10 text-success">
          <CheckCircleIcon aria-hidden="true" />
          <AlertTitle>{messages.clinicalDocumentRevisionSaved}</AlertTitle>
          <AlertDescription className="text-success/90">
            <span>
              {zh
                ? `第 ${latestSignedDocument?.revisionNumber ?? signedDocuments.length} 版门急诊病历修订已正式签署并归入本次就诊记录，可继续开立医嘱或完诊。`
                : messages.encounterStillInProgress}
            </span>
          </AlertDescription>
        </Alert>
      ) : showInitialSignedAlert ? (
        <Alert className="cm-emr-print-hide border-success/40 bg-success/10 text-success">
          <CheckCircleIcon aria-hidden="true" />
          <AlertTitle>{messages.clinicalDocumentSigned}</AlertTitle>
          <AlertDescription className="text-success/90">
            <span>{zh ? '门急诊病历已正式签署并归入本次就诊记录，可继续开立医嘱或完诊。' : messages.encounterStillInProgress}</span>
          </AlertDescription>
        </Alert>
      ) : null}

      {signedDocuments.length > 0 ? (
        <>
          {!allowRevision || latestSignedDocument === undefined ? (
            latestSignedDocument === undefined ? null : (
              <div className="cm-emr-stage">
                <ClinicalDocumentContentView
                  content={latestSignedDocument.content}
                  detail={detail}
                  diagnosisCatalog={diagnosisCatalog}
                  locale={locale}
                  messages={messages}
                  paperMeta={paperMeta}
                  revisionNumber={latestSignedDocument.revisionNumber}
                  revisionReason={latestSignedDocument.revisionReason}
                  signed
                  signedAt={latestSignedDocument.signedAt}
                  zoomPercent={zoomPercent}
                />
              </div>
            )
          ) : (
            <div className="flex flex-col gap-3">
              {!revisionOpen ? (
                <div className="cm-emr-stage">
                  <ClinicalDocumentContentView
                    content={latestSignedDocument.content}
                    detail={detail}
                    diagnosisCatalog={diagnosisCatalog}
                    locale={locale}
                    messages={messages}
                    paperMeta={paperMeta}
                    revisionNumber={latestSignedDocument.revisionNumber}
                    revisionReason={latestSignedDocument.revisionReason}
                    signed
                    signedAt={latestSignedDocument.signedAt}
                    zoomPercent={zoomPercent}
                  />
                </div>
              ) : (
                <ClinicalDocumentForm
                  baselineContent={latestSignedDocument.content}
                  clean={paperMode === 'clean'}
                  content={activeRevisionDraft ?? latestSignedDocument.content}
                  detail={detail}
                  diagnoses={paperDiagnoses}
                  flashingField={flashingField}
                  formName={messages.clinicalDocumentRevisionForm}
                  historyRequirements={detail.clinicalHistory}
                  idPrefix={`clinical-document-revision-${latestSignedDocument.compositionId}`}
                  includeRevisionReason
                  insertHandlerRef={revisionInsertHandlerRef}
                  key={`${detail.caseId}:${latestSignedDocument.compositionId}:${detail.clinicalDocument?.draft?.version ?? 0}`}
                  locale={locale}
                  messages={messages}
                  onDocumentChange={onDocumentChange}
                  onOpenDiagnosis={onOpenDiagnosis}
                  onOpenInsertDiagnosis={() => setInsertDiagnosisOpen(true)}
                  {...(detail.encounter.status === 'in-progress' && actions.save !== undefined ? {
                    onSaveDraft: (document: ClinicalDocumentContent) => {
                      onDocumentChange(document)
                      actions.save?.onSubmit(document)
                    },
                    saveDraftLabel: zh ? '保存修订草稿' : 'Save revision draft',
                    saveDraftPending: actions.save.pending,
                    ...(hasPendingRevisionDraft ? {
                      discardDraftLabel: zh ? '放弃修订草稿' : 'Discard revision draft',
                      onDiscardDraft: () => {
                        onDocumentChange(latestSignedDocument.content)
                        if (serverRevisionDraft !== undefined) actions.save?.onSubmit(latestSignedDocument.content)
                        if (!defaultRevisionOpen) setRevisionOpen(false)
                      },
                    } : {}),
                  } : {})}
                  onSubmit={(document, reason) => setRevisionPreview({
                    caseId: detail.caseId,
                    compositionId: latestSignedDocument.compositionId,
                    compositionVersion: latestSignedDocument.compositionVersion,
                    document,
                    encounterId: detail.encounter.id,
                    encounterVersion: detail.encounter.versionId,
                    previewedAt: new Date().toISOString(),
                    reason,
                  })}
                  paperMeta={paperMeta}
                  pending={actions.revise.pending}
                  pendingLabel={messages.revisingClinicalDocument}
                  submitLabel={messages.submitClinicalDocumentRevision}
                  updates={updates}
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
                    <div className="max-h-[65vh] overflow-y-auto rounded-md bg-muted/50 p-3">
                      <ClinicalDocumentContentView
                        content={revisionPreview.document}
                        detail={detail}
                        diagnosisCatalog={diagnosisCatalog}
                        inDialog
                        locale={locale}
                        messages={messages}
                        paperMeta={paperMeta}
                        revisedFields={new Set(
                          clinicalDocumentFieldSchema.options.filter(
                            field => (revisionPreview.document[field] ?? '').trim() !== (latestSignedDocument.content[field] ?? '').trim(),
                          ),
                        )}
                        revisionNumber={latestSignedDocument.revisionNumber + 1}
                        revisionReason={revisionPreview.reason}
                        signed={false}
                        signedAt={revisionPreview.previewedAt}
                      />
                    </div>
                  )}
                  <AlertDialogFooter>
                    <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
                    <AlertDialogAction
                      data-agent-confirm={messages.confirmClinicalDocumentRevisionAction}
                      disabled={actions.revise.pending}
                      onClick={() => {
                        if (revisionPreview === undefined) return
                        const { previewedAt: _previewedAt, ...payload } = revisionPreview
                        actions.revise.onSubmit(payload)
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
          <section aria-labelledby="signed-clinical-document-history-heading" className="cm-emr-print-hide flex min-w-0 flex-col gap-3 border-t pt-4" key={detail.caseId}>
            <h4 className="text-sm font-semibold" id="signed-clinical-document-history-heading">
              {messages.signedClinicalDocumentHistory}
            </h4>
            <ol className="flex min-w-0 flex-col gap-2.5">
              {signedDocuments.map(document => (
                <li className="min-w-0" key={document.documentId}>
                  <details className="group rounded-md border bg-card">
                    <summary className="flex cursor-pointer list-none items-start gap-3 rounded-md p-3 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                        <span className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline">
                            {zh ? `第 ${document.revisionNumber} 次签署` : `Signed #${document.revisionNumber}`}
                          </Badge>
                          {document.documentId === latestSignedDocument?.documentId
                            ? <Badge variant="secondary">{zh ? '当前生效' : 'Current'}</Badge> : null}
                          <time className="text-xs text-muted-foreground tabular-nums" dateTime={document.signedAt}>
                            {messages.signedAt} {formatClinicalDateTime(document.signedAt, locale)}
                          </time>
                        </span>
                        {document.revisionReason === undefined ? null : (
                          <span className="line-clamp-2 break-words text-xs text-muted-foreground">
                            {messages.revisionReason}{zh ? '：' : ': '}{document.revisionReason}
                          </span>
                        )}
                      </span>
                      <ChevronDownIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 group-open:rotate-180" />
                    </summary>
                    <div className="flex min-w-0 flex-col gap-3 border-t bg-muted/40 p-3">
                      <ClinicalDocumentContentView
                        content={document.content}
                        detail={detail}
                        diagnosisCatalog={diagnosisCatalog}
                        inDialog
                        locale={locale}
                        messages={messages}
                        paperMeta={paperMeta}
                        revisionNumber={document.revisionNumber}
                        revisionReason={document.revisionReason}
                        signed
                        signedAt={document.signedAt}
                      />
                    </div>
                  </details>
                </li>
              ))}
            </ol>
          </section>
        </>
      ) : (
        <>
          {actions.cancelSign?.error == null ? null : (
            <ErrorAlert
              title={messages.operationFailed}
              message={getWorkspaceErrorMessage(actions.cancelSign.error, messages)}
            />
          )}
          <form
            aria-label={messages.structuredClinicalDocument}
            className="flex flex-col gap-3"
            onSubmit={event => {
              event.preventDefault()
              actions.prepareSign.onSubmit(workingDocument)
            }}
          >
            <div className="cm-emr-stage">
              <ClinicalDocumentPaperFrame
                clean={paperMode === 'clean'}
                detail={detail}
                locale={locale}
                messages={messages}
                paperMeta={paperMeta}
                stampLabel={zh ? '草稿' : 'Draft'}
                stampTone="draft"
                zoomPercent={zoomPercent}
              >
                <ClinicalRecordEditor
                  caseId={detail.caseId}
                  content={workingDocument}
                  detail={detail}
                  diagnoses={paperDiagnoses}
                  disabled={preparing || cancelPending}
                  fieldProvenance={fieldProvenance}
                  flashingField={flashingField}
                  historyRequirements={detail.clinicalHistory}
                  idPrefix={`clinical-record-${detail.caseId}`}
                  locale={locale}
                  messages={messages}
                  onChange={onDocumentChange}
                  onOpenDiagnosis={onOpenDiagnosis}
                  onOpenInsertDiagnosis={() => setInsertDiagnosisOpen(true)}
                  onRevertAmbientField={onRevertAmbientField}
                  updates={updates}
                />
              </ClinicalDocumentPaperFrame>
            </div>
            {hideInlineActions ? null : (
              <div className="cm-emr-print-hide flex flex-wrap items-center justify-end gap-2 border-t pt-3">
                {actions.save?.hasUnsavedChanges ? (
                  <p role="status" className="mr-auto text-sm text-muted-foreground">
                    {messages.clinicalDocumentDraftUnsaved}
                  </p>
                ) : null}
                {actions.save === undefined ? null : (
                  <Button disabled={actions.save.pending || preparing || cancelPending} onClick={() => actions.save?.onSubmit(workingDocument)} type="button" variant="outline">
                    {messages.saveClinicalDocumentDraft}
                  </Button>
                )}
                <Button disabled={preparing || cancelPending} type="submit" variant="outline">
                  {actions.prepareSign.pending
                    ? <RefreshCwIcon aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                    : <FileSignatureIcon aria-hidden="true" data-icon="inline-start" />}
                  {actions.prepareSign.pending ? messages.signingClinicalRecord : messages.signClinicalRecord}
                </Button>
              </div>
            )}
          </form>
          {actions.prepareSign.error === null ? null : (
            <ErrorAlert
              message={getWorkspaceErrorMessage(actions.prepareSign.error, messages)}
              title={getWorkspaceErrorTitle(actions.prepareSign.error, messages, messages.operationFailed)}
            />
          )}
          <AlertDialog
            pending={actions.sign.pending || cancelPending}
            onOpenChange={open => {
              if (!open) actions.prepareSign.onReset()
            }}
            open={currentPreview !== undefined}
          >
            <AlertDialogContent className="w-[calc(100%-2rem)] data-[size=default]:max-w-4xl data-[size=default]:sm:max-w-4xl">
              <AlertDialogHeader>
                <AlertDialogTitle>{messages.confirmClinicalRecordSign}</AlertDialogTitle>
                <AlertDialogDescription>{messages.clinicalDocumentSignDescription}</AlertDialogDescription>
              </AlertDialogHeader>
              {currentPreview === undefined ? null : (
                <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto rounded-md bg-muted/50 p-3">
                  <ClinicalDocumentContentView
                    content={currentPreview.document.content}
                    detail={detail}
                    diagnosisCatalog={diagnosisCatalog}
                    inDialog
                    locale={locale}
                    messages={messages}
                    paperMeta={paperMeta}
                    signed={false}
                    signedAt={signPreviewTimestamp}
                  />
                  {actions.sign.error === null ? null : (
                    <ErrorAlert
                      title={messages.operationFailed}
                      message={getWorkspaceErrorMessage(actions.sign.error, messages)}
                    />
                  )}
                  {actions.cancelSign?.error == null ? null : (
                    <ErrorAlert
                      title={messages.operationFailed}
                      message={getWorkspaceErrorMessage(actions.cancelSign.error, messages)}
                    />
                  )}
                </div>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel>
                  {messages.cancel}
                </AlertDialogCancel>
                <Button
                  data-agent-confirm={messages.confirmClinicalRecordSign}
                  disabled={currentPreview === undefined || actions.sign.pending || cancelPending}
                  onClick={() => {
                    if (currentPreview !== undefined) actions.sign.onSubmit(currentPreview)
                  }}
                  type="button"
                >
                  {actions.sign.pending
                    ? <RefreshCwIcon aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                    : <CheckCircleIcon aria-hidden="true" data-icon="inline-start" />}
                  {messages.confirmClinicalRecordSign}
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          {actions.sign.error === null ? null : (
            <ErrorAlert
              message={getWorkspaceErrorMessage(actions.sign.error, messages)}
              title={getWorkspaceErrorTitle(actions.sign.error, messages, messages.operationFailed)}
            />
          )}
        </>
      )}

      <InsertDiagnosisDialog
        diagnoses={paperDiagnoses}
        locale={locale}
        onInsert={handleInsertDiagnoses}
        onOpenChange={setInsertDiagnosisOpen}
        open={insertDiagnosisOpen}
      />
    </section>
  )
}

const paperStackClassName = 'flex flex-col gap-2'
const reproductiveGridClassName = 'cm-emr-repro-grid grid grid-cols-1 gap-2 @min-[540px]/emr-paper:grid-cols-2'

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
  maxLength: number
  multiline: boolean
  placeholderZh: string
  placeholderEn: string
  rows?: number | undefined
}

function ClinicalRecordEditor({
  caseId,
  content,
  detail,
  diagnoses,
  disabled,
  fieldProvenance,
  flashingField,
  idPrefix,
  locale,
  messages,
  onChange,
  onOpenDiagnosis,
  onOpenInsertDiagnosis,
  onRevertAmbientField,
  updates,
  historyRequirements,
}: {
  caseId: string
  detail: DoctorCaseDetail
  diagnoses: readonly PaperDiagnosisEntry[]
  fieldProvenance?: Record<string, AmbientFieldProvenance> | undefined
  flashingField?: AmbientClinicalDocumentFieldKey | null | undefined
  historyRequirements: ClinicalHistoryRequirements | undefined
  content: ClinicalDocumentContent
  disabled: boolean
  idPrefix: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onChange: (document: ClinicalDocumentContent) => void
  onOpenDiagnosis?: (() => void) | undefined
  onOpenInsertDiagnosis?: (() => void) | undefined
  onRevertAmbientField?: ((field: AmbientClinicalDocumentFieldKey, previousValue: string, updatedAt?: string) => void) | undefined
  updates: ClinicalDocumentUpdates | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const leadingFields: EditorFieldSpec[] = [
    { field: 'chiefComplaint', label: messages.chiefComplaint, maxLength: 1_000, multiline: false, placeholderZh: '主要症状、部位及持续时间', placeholderEn: 'Primary symptom and duration' },
    { field: 'historyOfPresentIllness', label: messages.historyOfPresentIllness, maxLength: 5_000, multiline: true, rows: 3, placeholderZh: '起病情况、演变过程、伴随症状及诊治经过', placeholderEn: 'Onset, course, associated symptoms, and prior care' },
    { field: 'priorMedicalHistory', label: messages.priorMedicalHistory, maxLength: 4_000, multiline: true, rows: 2, placeholderZh: '慢性病史、手术外伤史及长期用药情况', placeholderEn: 'Past conditions, surgeries, and regular medications' },
    { field: 'familyHistory', label: messages.familyHistory, maxLength: 4_000, multiline: true, rows: 1, placeholderZh: '直系亲属遗传病或重大慢病史', placeholderEn: 'Relevant family history' },
    { field: 'allergyHistory', label: messages.allergyHistory, maxLength: 4_000, multiline: true, rows: 1, placeholderZh: '药物或食物过敏史及具体反应', placeholderEn: 'Medication or food allergies' },
  ]
  const reproductiveFields: EditorFieldSpec[] = [
    { field: 'menstrualHistory', label: messages.menstrualHistory, maxLength: 4_000, multiline: true, rows: 2, placeholderZh: '初潮、周期、经期及末次月经', placeholderEn: 'Menstrual history' },
    { field: 'obstetricHistory', label: messages.obstetricHistory, maxLength: 4_000, multiline: true, rows: 2, placeholderZh: '孕产次及异常孕产史', placeholderEn: 'Obstetric history' },
  ]
  const examFields: EditorFieldSpec[] = [
    { field: 'physicalExamination', label: messages.physicalExamination, maxLength: 4_000, multiline: true, rows: 3, placeholderZh: '一般情况及专科阳性/重要阴性体征', placeholderEn: 'General and focused physical exam findings' },
    { field: 'auxiliaryExamination', label: messages.auxiliaryExamination, maxLength: 4_000, multiline: true, rows: 2, placeholderZh: '本次就诊检验、心电图或影像关键结果', placeholderEn: 'Key laboratory, ECG, or imaging findings' },
  ]
  const conclusionFields: EditorFieldSpec[] = [
    { field: 'assessment', label: messages.assessment, maxLength: 4_000, multiline: true, rows: 2, placeholderZh: '结合病史、体征与检查的初步临床分析与鉴别要点', placeholderEn: 'Initial clinical reasoning and differential' },
    { field: 'disposition', label: messages.disposition, maxLength: 4_000, multiline: true, rows: 3, placeholderZh: '首版可先留空，待检查回报或方案确定后于完诊前补齐（用药处置、住院/转诊与健康指导）', placeholderEn: 'Optional on v1; complete treatment and disposition before encounter completion' },
    { field: 'followUp', label: messages.followUp, maxLength: 4_000, multiline: true, rows: 2, placeholderZh: '首版可先留空，完诊前补齐复诊时间节点与急诊预警指征', placeholderEn: 'Optional on v1; complete follow-up plan and return precautions before completion' },
  ]

  const renderField = (spec: EditorFieldSpec, collapseAction: ReactNode = null) => {
    const { field, label, maxLength, multiline, placeholderEn, placeholderZh, rows = 2 } = spec
    const id = `${idPrefix}-${field}`
    const value = content[field] ?? ''
    const reproductiveHistory = field === 'menstrualHistory' || field === 'obstetricHistory'
    const optional = field === 'familyHistory' || field === 'allergyHistory' || field === 'auxiliaryExamination'
      || field === 'disposition' || field === 'followUp'
      || reproductiveHistory && !isReproductiveHistoryRequired(historyRequirements, field)
    const trailing = field === 'obstetricHistory' ? collapseAction : null
    const prov = fieldProvenance?.[field]
    const activeProv = !disabled && prov !== undefined && prov.status === 'active' ? prov : undefined
    const isFlashing = flashingField === field

    const isReproductive = reproductiveHistory
    return (
      <Field
        key={field}
        data-ambient-field-highlighted={isFlashing ? 'true' : undefined}
        data-clinical-document-field={field}
        className={cn(
          'cm-emr-row gap-1!',
          isFlashing && 'bg-info/10 ring-2 ring-info/70',
        )}
      >
        <div className={cn('flex flex-col gap-1', !isReproductive && 'cm-emr-row-layout @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5')}>
          {isReproductive ? (
            <div className="flex min-h-6 items-center justify-between gap-2">
              <ClinicalFieldLabel
                htmlFor={id}
                label={label}
                locale={locale}
                muted={historyRequirements?.showByDefault === false}
                required={!optional}
              />
              {trailing}
            </div>
          ) : (
            <ClinicalFieldLabel
              htmlFor={id}
              label={label}
              locale={locale}
              muted={false}
              required={!optional}
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-1 in-data-[agent-draft-source]:pe-14">
            {updates?.fields[field] !== undefined || activeProv !== undefined || (!isReproductive && trailing != null) ? (
              <div className="cm-emr-edit-only flex flex-wrap items-center gap-1.5 font-sans">
                {activeProv !== undefined ? (
                  <div
                    className="inline-flex items-center gap-0.5 rounded-full border border-info/30 bg-info/10 px-1 py-0.5"
                    data-testid={`emr-provenance-bar-${field}`}
                  >
                    <Button
                      className="h-5 gap-1 rounded-full px-1.5 text-[11px] font-medium text-info hover:bg-info/15 hover:text-info"
                      data-testid={`emr-provenance-locate-${field}`}
                      onClick={() => useConsultationAmbientStore.getState().requestLocateTurn(caseId, activeProv.sourceTurnId)}
                      size="xs"
                      title={zh ? `定位至第 ${activeProv.roundNumber} 轮患者原话` : `Jump to patient round #${activeProv.roundNumber}`}
                      type="button"
                      variant="ghost"
                    >
                      <SparklesIcon aria-hidden="true" className="size-3" />
                      <span>
                        {zh
                          ? `第 ${activeProv.roundNumber} 轮 · 定位原话`
                          : `Round ${activeProv.roundNumber} · Source`}
                      </span>
                    </Button>
                    <Button
                      aria-label={zh ? `确认保留「${label}」自动记录` : `Accept auto-recorded ${label}`}
                      className="size-5 rounded-full p-0 text-success hover:bg-success/15 hover:text-success"
                      data-testid={`emr-provenance-accept-${field}`}
                      onClick={() => useConsultationAmbientStore.getState().requestResolveProvenance(caseId, field, 'accept', undefined, activeProv.updatedAt)}
                      size="xs"
                      title={zh ? '确认保留' : 'Accept'}
                      type="button"
                      variant="ghost"
                    >
                      <CheckIcon aria-hidden="true" className="size-3" />
                    </Button>
                    <Button
                      aria-label={zh ? `撤回「${label}」自动记录` : `Revert auto-recorded ${label}`}
                      className="h-5 gap-0.5 rounded-full px-1.5 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      data-testid={`emr-provenance-revert-${field}`}
                      onClick={() => {
                        if (onRevertAmbientField !== undefined) {
                          onRevertAmbientField(field, activeProv.previousValue, activeProv.updatedAt)
                        } else {
                          useConsultationAmbientStore.getState().requestResolveProvenance(caseId, field, 'revert', activeProv.previousValue, activeProv.updatedAt)
                        }
                      }}
                      size="xs"
                      title={zh ? '撤回为自动记录前内容' : 'Revert to previous content'}
                      type="button"
                      variant="ghost"
                    >
                      <Undo2Icon aria-hidden="true" className="size-3" />
                      <span>{zh ? '撤回' : 'Revert'}</span>
                    </Button>
                  </div>
                ) : null}
                {updates?.fields[field] === undefined ? null : (
                  <span className="clinical-document-update-label" role="status">{messages.clinicalDocumentFieldUpdated}</span>
                )}
                {isReproductive ? null : trailing}
              </div>
            ) : null}
            {field === 'physicalExamination' && !hasLeadingVitalsText(value) ? (
              <ClinicalDocumentPaperVitalsStrip detail={detail} locale={locale} />
            ) : null}
            <ClinicalDocumentUpdateControl field={field} updates={updates}>
              <div className="cm-emr-island" data-print-value={value}>
                <span aria-hidden="true" className="cm-emr-island-bracket">[</span>
                {multiline ? (
                  <Textarea
                    className="cm-emr-island-control min-h-9 flex-1 resize-y"
                    disabled={disabled}
                    id={id}
                    maxLength={maxLength}
                    minLength={optional ? undefined : reproductiveHistory ? 1 : 2}
                    onChange={event => onChange({ ...content, [field]: event.currentTarget.value })}
                    placeholder={zh ? placeholderZh : placeholderEn}
                    required={!optional}
                    rows={rows}
                    value={value}
                  />
                ) : (
                  <Input
                    className="cm-emr-island-control h-8 flex-1"
                    disabled={disabled}
                    id={id}
                    maxLength={maxLength}
                    minLength={optional ? undefined : 2}
                    onChange={event => onChange({ ...content, [field]: event.currentTarget.value })}
                    placeholder={zh ? placeholderZh : placeholderEn}
                    required={!optional}
                    value={value}
                  />
                )}
                <span aria-hidden="true" className="cm-emr-island-bracket">]</span>
              </div>
            </ClinicalDocumentUpdateControl>
          </div>
        </div>
      </Field>
    )
  }

  return (
    <FieldGroup className={paperStackClassName}>
      {leadingFields.map(spec => renderField(spec))}
      <ReproductiveHistoryGroup
        key={`${idPrefix}-reproductive`}
        collapsible={historyRequirements?.showByDefault === false}
        disabled={disabled}
        gridClassName={reproductiveGridClassName}
        hasContent={hasReproductiveHistoryContent(content)}
        messages={messages}
      >
        {collapseAction => reproductiveFields.map(spec => renderField(spec, collapseAction))}
      </ReproductiveHistoryGroup>
      {examFields.map(spec => renderField(spec))}
      <ClinicalDocumentPaperDiagnosisSection
        diagnoses={diagnoses}
        editable={!disabled}
        locale={locale}
        onOpenDiagnosis={onOpenDiagnosis}
        onOpenInsertDialog={onOpenInsertDiagnosis}
      />
      {conclusionFields.map(spec => renderField(spec))}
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

interface RevisionFieldSpec {
  field: keyof ClinicalDocumentContent
  idSuffix: string
  label: string
  maxLength: number
  minLength?: number | undefined
  rows?: number | undefined
  required?: boolean | undefined
}

const REVISION_REASON_PRESETS_ZH = [
  '诊断更新',
  '补充检验检查结果',
  '补充病史与体征',
  '调整处置与随访',
] as const

const REVISION_REASON_PRESETS_EN = [
  'Diagnosis updated',
  'Added lab or exam findings',
  'Updated history and exam',
  'Adjusted treatment and follow-up',
] as const

function ClinicalDocumentForm({
  baselineContent,
  clean = false,
  content,
  detail,
  diagnoses,
  discardDraftLabel,
  flashingField,
  formName,
  historyRequirements,
  idPrefix,
  includeRevisionReason = false,
  insertHandlerRef,
  locale,
  messages,
  onDiscardDraft,
  onDocumentChange,
  onOpenDiagnosis,
  onOpenInsertDiagnosis,
  onSaveDraft,
  onSubmit,
  paperMeta,
  pending,
  pendingLabel,
  saveDraftLabel,
  saveDraftPending = false,
  submitLabel,
  updates,
  zoomPercent = DEFAULT_EMR_PAPER_ZOOM,
}: {
  baselineContent?: ClinicalDocumentContent | undefined
  clean?: boolean | undefined
  content: ClinicalDocumentContent
  detail: DoctorCaseDetail
  diagnoses: readonly PaperDiagnosisEntry[]
  discardDraftLabel?: string | undefined
  flashingField?: AmbientClinicalDocumentFieldKey | null | undefined
  formName: string
  historyRequirements: ClinicalHistoryRequirements | undefined
  idPrefix: string
  includeRevisionReason?: boolean
  insertHandlerRef?: { current: ((selected: PaperDiagnosisEntry[]) => void) | null } | undefined
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onDiscardDraft?: (() => void) | undefined
  onDocumentChange?: ((document: ClinicalDocumentContent) => void) | undefined
  onOpenDiagnosis?: (() => void) | undefined
  onOpenInsertDiagnosis?: (() => void) | undefined
  onSaveDraft?: ((document: ClinicalDocumentContent) => void) | undefined
  onSubmit: (document: ClinicalDocumentContent, reason: string) => void
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  pending: boolean
  pendingLabel: string
  saveDraftLabel?: string | undefined
  saveDraftPending?: boolean | undefined
  submitLabel: string
  updates?: ClinicalDocumentUpdates | undefined
  zoomPercent?: EmrPaperZoomPercent | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const revisionReasonPresets = zh ? REVISION_REASON_PRESETS_ZH : REVISION_REASON_PRESETS_EN
  const defaultRevisionReason = revisionReasonPresets[0]
  const formRef = useRef<HTMLFormElement>(null)
  const previousContentRef = useRef(content)
  const [reasonText, setReasonText] = useState<string>(defaultRevisionReason)
  useEffect(() => {
    setReasonText(current => (
      current === REVISION_REASON_PRESETS_ZH[0] || current === REVISION_REASON_PRESETS_EN[0]
        ? defaultRevisionReason
        : current
    ))
  }, [defaultRevisionReason])
  const [draftValues, setDraftValues] = useState<ClinicalDocumentContent>(() => content)
  const draftValuesRef = useRef(draftValues)
  draftValuesRef.current = draftValues
  useEffect(() => {
    if (hasClinicalDocumentContentDifference(previousContentRef.current, content)) {
      previousContentRef.current = content
      setDraftValues(content)
    }
  }, [content])

  useEffect(() => {
    if (insertHandlerRef === undefined) return
    insertHandlerRef.current = (selected: PaperDiagnosisEntry[]) => {
      const nextDocument: ClinicalDocumentContent = {
        ...draftValuesRef.current,
        assessment: appendDiagnosesToAssessment(draftValuesRef.current.assessment, selected, locale),
      }
      previousContentRef.current = nextDocument
      draftValuesRef.current = nextDocument
      setDraftValues(nextDocument)
      setReasonText(current => (current.trim().length === 0 ? defaultRevisionReason : current))
      onDocumentChange?.(nextDocument)
      const seenRevision = updates?.fields.assessment
      if (seenRevision !== undefined) updates?.onSeen('assessment', seenRevision)
    }
    return () => {
      insertHandlerRef.current = null
    }
  }, [defaultRevisionReason, insertHandlerRef, locale, onDocumentChange, updates])

  const leadingFields: RevisionFieldSpec[] = [
    { field: 'chiefComplaint', idSuffix: 'chief-complaint', label: messages.chiefComplaint, maxLength: 1_000, minLength: 2, rows: 1, required: true },
    { field: 'historyOfPresentIllness', idSuffix: 'history', label: messages.historyOfPresentIllness, maxLength: 5_000, minLength: 2, rows: 3, required: true },
    { field: 'priorMedicalHistory', idSuffix: 'prior-history', label: messages.priorMedicalHistory, maxLength: 4_000, minLength: 2, rows: 2, required: true },
    { field: 'familyHistory', idSuffix: 'familyHistory', label: messages.familyHistory, maxLength: 4_000, rows: 1, required: false },
    { field: 'allergyHistory', idSuffix: 'allergyHistory', label: messages.allergyHistory, maxLength: 4_000, rows: 1, required: false },
  ]
  const examFields: RevisionFieldSpec[] = [
    { field: 'physicalExamination', idSuffix: 'examination', label: messages.physicalExamination, maxLength: 4_000, minLength: 2, rows: 3, required: true },
    { field: 'auxiliaryExamination', idSuffix: 'auxiliary', label: messages.auxiliaryExamination, maxLength: 4_000, rows: 2, required: false },
  ]
  const conclusionFields: RevisionFieldSpec[] = [
    { field: 'assessment', idSuffix: 'assessment', label: messages.assessment, maxLength: 4_000, minLength: 2, rows: 2, required: true },
    { field: 'disposition', idSuffix: 'disposition', label: messages.disposition, maxLength: 4_000, rows: 3, required: false },
    { field: 'followUp', idSuffix: 'follow-up', label: messages.followUp, maxLength: 4_000, rows: 2, required: false },
  ]

  const renderRevisionField = (
    spec: RevisionFieldSpec,
    options: { muted?: boolean; trailing?: ReactNode } = {},
  ) => {
    const id = `${idPrefix}-${spec.idSuffix}`
    const value = draftValues[spec.field] ?? ''
    const revised = baselineContent !== undefined
      && value.trim() !== (baselineContent[spec.field] ?? '').trim()
    const hasLiveUpdate = updates?.fields[spec.field] !== undefined
    const isFlashing = flashingField === spec.field
    const trailing = options.trailing ?? null
    const isReproductive = spec.field === 'menstrualHistory' || spec.field === 'obstetricHistory'
    return (
      <Field
        key={spec.field}
        assistedEnabled={revised}
        className={cn(
          'cm-emr-row gap-1!',
          revised && 'cm-emr-row--revised',
          isFlashing && 'bg-info/10 ring-2 ring-info/70',
        )}
        data-ambient-field-highlighted={isFlashing ? 'true' : undefined}
        data-clinical-document-field={spec.field}
        data-clinical-document-revised={revised ? 'true' : undefined}
      >
        <div className={cn('flex flex-col gap-1', !isReproductive && 'cm-emr-row-layout @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5')}>
          {isReproductive ? (
            <div className="flex min-h-6 items-center justify-between gap-2">
              <ClinicalFieldLabel
                htmlFor={id}
                label={spec.label}
                locale={locale}
                muted={options.muted}
                required={spec.required === true}
              />
              {trailing}
            </div>
          ) : (
            <ClinicalFieldLabel
              htmlFor={id}
              label={spec.label}
              locale={locale}
              muted={options.muted}
              required={spec.required === true}
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-1 in-data-[agent-draft-source]:pe-14">
            {hasLiveUpdate || revised || (!isReproductive && trailing != null) ? (
              <div className="cm-emr-edit-only flex flex-wrap items-center gap-1.5 font-sans">
                {hasLiveUpdate ? (
                  <span className="clinical-document-update-label" role="status">
                    {messages.clinicalDocumentFieldUpdated}
                  </span>
                ) : revised ? (
                  <Badge
                    className="h-5 border-info/40 bg-info/10 px-1.5 text-[11px] font-medium text-info"
                    data-testid={`emr-revision-diff-badge-${spec.field}`}
                    variant="outline"
                  >
                    {zh ? '已修订' : 'Revised'}
                  </Badge>
                ) : null}
                {isReproductive ? null : trailing}
              </div>
            ) : null}
            {spec.field === 'physicalExamination' && !hasLeadingVitalsText(value) ? (
              <ClinicalDocumentPaperVitalsStrip detail={detail} locale={locale} />
            ) : null}
            <ClinicalDocumentUpdateControl field={spec.field} updates={updates}>
              <div className="cm-emr-island" data-print-value={value}>
                <span aria-hidden="true" className="cm-emr-island-bracket">[</span>
                <Textarea
                  className="cm-emr-island-control min-h-9 flex-1 resize-y"
                  id={id}
                  maxLength={spec.maxLength}
                  minLength={spec.minLength}
                  name={spec.field}
                  onChange={event => {
                    const nextValue = event.currentTarget.value
                    setDraftValues(current => ({ ...current, [spec.field]: nextValue }))
                    const seenRevision = updates?.fields[spec.field]
                    if (seenRevision !== undefined) updates?.onSeen(spec.field, seenRevision)
                  }}
                  required={spec.required === true}
                  rows={spec.rows ?? 2}
                  value={value}
                />
                <span aria-hidden="true" className="cm-emr-island-bracket">]</span>
              </div>
            </ClinicalDocumentUpdateControl>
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
          stampLabel={zh ? '修订草稿' : 'Revision draft'}
          stampTone="revising"
          zoomPercent={zoomPercent}
        >
          <FieldGroup className={paperStackClassName}>
            {leadingFields.map(spec => renderRevisionField(spec))}
            <ReproductiveHistoryGroup
              key={`${idPrefix}-reproductive`}
              collapsible={historyRequirements?.showByDefault === false}
              disabled={pending}
              gridClassName={reproductiveGridClassName}
              hasContent={hasReproductiveHistoryContent(draftValues)}
              messages={messages}
            >
              {collapseAction => (['menstrualHistory', 'obstetricHistory'] as const).map(field => {
                const required = isReproductiveHistoryRequired(historyRequirements, field)
                return renderRevisionField(
                  {
                    field,
                    idSuffix: field,
                    label: messages[field],
                    maxLength: 4_000,
                    rows: 2,
                    required,
                  },
                  {
                    muted: historyRequirements?.showByDefault === false,
                    trailing: field === 'obstetricHistory' ? collapseAction : null,
                  },
                )
              })}
            </ReproductiveHistoryGroup>
            {examFields.map(spec => renderRevisionField(spec))}
            <ClinicalDocumentPaperDiagnosisSection
              diagnoses={diagnoses}
              editable={!pending}
              locale={locale}
              onOpenDiagnosis={onOpenDiagnosis}
              onOpenInsertDialog={onOpenInsertDiagnosis}
            />
            {conclusionFields.map(spec => renderRevisionField(spec))}
            {includeRevisionReason ? (
              <Field className="cm-emr-edit-only mt-3 flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 font-sans">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-0.5">
                    <FieldLabel className="pe-0! text-xs font-semibold text-warning" htmlFor={`${idPrefix}-reason`}>
                      {messages.revisionReason}
                    </FieldLabel>
                    <span aria-hidden="true" data-required-indicator="" className="text-sm leading-none font-medium text-destructive select-none">
                      *
                    </span>
                  </div>
                  <div aria-label={zh ? '常用修订原因' : 'Common revision reasons'} className="flex flex-wrap items-center gap-1.5" role="group">
                    {revisionReasonPresets.map(preset => {
                      const selected = reasonText.trim() === preset
                      return (
                        <Button
                          aria-pressed={selected}
                          className={cn(
                            'h-6 rounded-full px-2.5 text-xs',
                            selected && 'border-primary/50 bg-primary/10 text-primary hover:bg-primary/15',
                          )}
                          key={preset}
                          onClick={() => setReasonText(preset)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          {preset}
                        </Button>
                      )
                    })}
                  </div>
                </div>
                <Textarea
                  className="min-h-16 bg-card"
                  id={`${idPrefix}-reason`}
                  maxLength={500}
                  minLength={2}
                  name="revisionReason"
                  onChange={event => setReasonText(event.currentTarget.value)}
                  placeholder={zh ? '请填写本次病历修订原因（至少 2 个字）' : 'Enter revision reason (at least 2 characters)'}
                  required
                  value={reasonText}
                />
              </Field>
            ) : null}
          </FieldGroup>
        </ClinicalDocumentPaperFrame>
      </div>
      <div className="cm-emr-print-hide flex flex-wrap justify-end gap-2">
        {onDiscardDraft === undefined || discardDraftLabel === undefined ? null : (
          <Button
            disabled={pending || saveDraftPending}
            onClick={onDiscardDraft}
            type="button"
            variant="ghost"
          >
            {discardDraftLabel}
          </Button>
        )}
        {onSaveDraft === undefined || saveDraftLabel === undefined ? null : (
          <Button
            disabled={pending || saveDraftPending}
            onClick={() => {
              if (formRef.current === null) return
              onSaveDraft(readFormDocument(formRef.current).document)
            }}
            type="button"
            variant="outline"
          >
            {saveDraftLabel}
          </Button>
        )}
        <Button
          data-unavailable={includeRevisionReason && reasonText.trim().length < 2 ? '' : undefined}
          disabled={pending || saveDraftPending}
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
  diagnosisCatalog,
  inDialog = false,
  locale = 'zh-CN',
  messages,
  paperMeta,
  revisedFields,
  revisionNumber,
  revisionReason,
  signed = false,
  signedAt,
  zoomPercent = DEFAULT_EMR_PAPER_ZOOM,
}: {
  content: ClinicalDocumentContent
  detail?: DoctorCaseDetail | undefined
  diagnosisCatalog?: ClinicalCatalog['diagnoses'] | undefined
  inDialog?: boolean | undefined
  locale?: WorkspaceLocale | undefined
  messages: ReturnType<typeof getWorkspaceMessages>
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  revisedFields?: ReadonlySet<keyof ClinicalDocumentContent> | undefined
  revisionNumber?: number | undefined
  revisionReason?: string | undefined
  signed?: boolean | undefined
  signedAt?: string | undefined
  zoomPercent?: EmrPaperZoomPercent | undefined
}): React.JSX.Element {
  const leadingFields = ['chiefComplaint', 'historyOfPresentIllness', 'priorMedicalHistory', 'familyHistory', 'allergyHistory'] as const
  const reproductiveFields = ['menstrualHistory', 'obstetricHistory'] as const
  const examFields = ['physicalExamination', 'auxiliaryExamination'] as const
  const conclusionFields = ['assessment', 'disposition', 'followUp'] as const
  const diagnoses = extractPaperDiagnoses(detail, diagnosisCatalog, locale)

  const renderReadOnlyField = (field: keyof ClinicalDocumentContent) => {
    const value = content[field]
    if (value === undefined) return null
    const revised = revisedFields?.has(field) === true
    const examDisplay = field === 'physicalExamination'
      ? resolvePaperPhysicalExamDisplay(value, detail?.presentation?.vitalSigns)
      : { bodyText: value, showVitalsStrip: false }
    const showBodyParagraph = examDisplay.bodyText.trim().length > 0 || !examDisplay.showVitalsStrip
    return (
      <div
        className={cn('cm-emr-row', revised && 'cm-emr-row--revised')}
        data-clinical-document-field={field}
        data-clinical-document-revised={revised ? 'true' : undefined}
        key={field}
      >
        <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
          <span className="cm-emr-label-col">
            {messages[field]}{locale === 'zh-CN' ? '：' : ': '}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {examDisplay.showVitalsStrip ? <ClinicalDocumentPaperVitalsStrip detail={detail} locale={locale} /> : null}
            {showBodyParagraph ? (
              <p className={cn('whitespace-pre-wrap break-words', !examDisplay.bodyText.trim() && 'text-muted-foreground')}>
                {examDisplay.bodyText.trim() ? examDisplay.bodyText : messages.clinicalHistoryNotRecorded}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  const showReproductive = detail?.clinicalHistory?.showByDefault !== false
    || hasReproductiveHistoryContent(content)

  return (
    <ClinicalDocumentPaperFrame
      clean
      detail={detail}
      inDialog={inDialog}
      locale={locale}
      messages={messages}
      paperMeta={paperMeta}
      revisionNumber={revisionNumber}
      revisionReason={revisionReason}
      signed={signed}
      signedAt={signedAt}
      zoomPercent={zoomPercent}
    >
      {leadingFields.map(renderReadOnlyField)}
      {showReproductive ? (
        <div className="cm-emr-repro-grid grid grid-cols-1 gap-2 @min-[540px]/emr-paper:grid-cols-2">
          {reproductiveFields.map(renderReadOnlyField)}
        </div>
      ) : null}
      {examFields.map(renderReadOnlyField)}
      {detail === undefined ? null : (
        <ClinicalDocumentPaperDiagnosisSection
          diagnoses={diagnoses}
          editable={false}
          locale={locale}
        />
      )}
      {conclusionFields.map(renderReadOnlyField)}
    </ClinicalDocumentPaperFrame>
  )
}
