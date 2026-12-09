import type {
  AmbientClinicalDocumentFieldKey,
  AmbientFieldProvenance,
} from '@clinmesh/contracts/agent-sessions'
import {
  clinicalDocumentFieldSchema,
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
import { cn } from '@clinmesh/ui/lib/utils'
import {
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  ClipboardPenIcon,
  FileSignatureIcon,
  RefreshCwIcon,
  SparklesIcon,
  Undo2Icon,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import {
  useCaseAmbientState,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import { hasClinicalDocumentContentDifference } from './clinical-document-content.ts'
import { ClinicalVisitKindControl, type ClinicalVisitKindAction } from './clinical-visit-kind-control.tsx'
import { ClinicalDocumentUpdateControl, type ClinicalDocumentUpdates } from './clinical-document-updates.tsx'
import { DoctorDraftField as Field } from './doctor-draft-fields.tsx'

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

export function ClinicalDocumentPage({
  actions,
  allowRevision,
  detail,
  updates,
  elementId,
  locale,
  messages,
  onDocumentChange,
  onRevertAmbientField,
  workingDocument,
  hideInlineActions = false,
  defaultRevisionOpen = true,
  openRevisionRequest = 0,
}: {
  actions: ClinicalDocumentPageActions
  allowRevision: boolean
  detail: DoctorCaseDetail
  updates?: ClinicalDocumentUpdates | undefined
  elementId: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onDocumentChange: (document: ClinicalDocumentContent) => void
  onRevertAmbientField?: ((field: AmbientClinicalDocumentFieldKey, previousValue: string, updatedAt?: string) => void) | undefined
  workingDocument: ClinicalDocumentContent
  hideInlineActions?: boolean | undefined
  defaultRevisionOpen?: boolean | undefined
  openRevisionRequest?: number | undefined
}): React.JSX.Element | null {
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
  const revisedFieldCount = latestSignedDocument === undefined || activeRevisionDraft === undefined
    ? 0
    : clinicalDocumentFieldSchema.options.filter(
        field => (activeRevisionDraft[field] ?? '').trim() !== (latestSignedDocument.content[field] ?? '').trim(),
      ).length
  const showPendingRevisionAlert = signedDocuments.length > 0 && allowRevision && latestSignedDocument !== undefined && hasPendingRevisionDraft
  const showRevisionSavedAlert = !showPendingRevisionAlert && signedDocuments.length > 0 && actions.revise.success
  const showInitialSignedAlert = !showPendingRevisionAlert && !showRevisionSavedAlert && actions.sign.success
  const [revisionPreview, setRevisionPreview] = useState<ClinicalDocumentRevisionInput>()
  const [revisionOpen, setRevisionOpen] = useState(defaultRevisionOpen || hasPendingRevisionDraft || openRevisionRequest > 0)
  useEffect(() => {
    if (defaultRevisionOpen || hasPendingRevisionDraft) setRevisionOpen(true)
  }, [defaultRevisionOpen, hasPendingRevisionDraft])
  useEffect(() => {
    if (openRevisionRequest > 0) setRevisionOpen(true)
  }, [openRevisionRequest])
  const root = useRef<HTMLElement>(null)
  const { fieldProvenance } = useCaseAmbientState(detail.caseId)
  const flashingField = useConsultationAmbientStore(state => state.flashingFieldByCaseId[detail.caseId] ?? null)

  if (
    signedDocuments.length === 0
    && detail.encounter.status !== 'in-progress'
  ) {
    return null
  }

  const currentPreview = actions.prepareSign.data
  const preparing = currentPreview !== undefined || actions.prepareSign.pending
  const cancelPending = actions.cancelSign?.pending === true
  return (
    <section
      aria-labelledby="structured-clinical-document-heading"
      className="flex flex-col gap-4"
      id={elementId}
      ref={root}
      tabIndex={-1}
    >
      <ClinicalVisitKindControl key={detail.caseId} context={detail.clinicalHistory} action={actions.confirmVisitKind} messages={messages} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold" id="structured-clinical-document-heading">{messages.structuredClinicalDocument}</h3>
      </div>
      {actions.save?.error == null ? null : <ErrorAlert
        message={getWorkspaceErrorMessage(actions.save.error, messages)}
        title={messages.saveClinicalDocumentDraft}
      />}
      {!hideInlineActions && actions.save?.success && !actions.save.hasUnsavedChanges ? <p role="status" className="text-sm text-muted-foreground">{messages.clinicalDocumentDraftSaved}</p> : null}
      {showPendingRevisionAlert ? (
        <Alert className="border-warning/50 bg-warning/10">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{locale === 'zh-CN' ? '存在待签署的病历修订草稿' : 'Pending clinical document revision draft'}</AlertTitle>
          <AlertDescription>
            {locale === 'zh-CN'
              ? `已签署第 ${latestSignedDocument.revisionNumber} 版病历；当前修订草稿有 ${revisedFieldCount} 项变更，完诊前须填写修订原因并提交病历修订签名，或放弃本次修订草稿以恢复至最近生效病历。`
              : `Signed v${latestSignedDocument.revisionNumber}; ${revisedFieldCount} field(s) differ from the signed record. Submit a signed clinical document revision with a reason, or discard the revision draft before completing the encounter.`}
          </AlertDescription>
        </Alert>
      ) : showRevisionSavedAlert ? (
        <Alert className="border-success/40 bg-success/10 text-success">
          <CheckCircleIcon aria-hidden="true" />
          <AlertTitle>{messages.clinicalDocumentRevisionSaved}</AlertTitle>
          <AlertDescription className="text-success/90">
            <span>
              {locale === 'zh-CN'
                ? `第 ${latestSignedDocument?.revisionNumber ?? signedDocuments.length} 版门急诊病历修订已正式签署并归入本次就诊记录，可继续开立医嘱或完诊。`
                : messages.encounterStillInProgress}
            </span>
          </AlertDescription>
        </Alert>
      ) : showInitialSignedAlert ? (
        <Alert className="border-success/40 bg-success/10 text-success">
          <CheckCircleIcon aria-hidden="true" />
          <AlertTitle>{messages.clinicalDocumentSigned}</AlertTitle>
          <AlertDescription className="text-success/90">
            <span>{locale === 'zh-CN' ? '门急诊病历已正式签署并归入本次就诊记录，可继续开立医嘱或完诊。' : messages.encounterStillInProgress}</span>
          </AlertDescription>
        </Alert>
      ) : null}
      {signedDocuments.length > 0 ? (
        <>
          {!allowRevision || latestSignedDocument === undefined ? null : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold">
                  {revisionOpen ? (locale === 'zh-CN' ? '更新病历记录' : 'Update clinical document') : (locale === 'zh-CN' ? '门诊病历已签署' : 'Signed clinical document')}
                </h4>
                {defaultRevisionOpen || hasPendingRevisionDraft ? null : (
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
              {!revisionOpen ? (
                <div className="rounded-lg border bg-card p-3">
                  <ClinicalDocumentContentView content={latestSignedDocument.content} messages={messages} />
                </div>
              ) : (
              <ClinicalDocumentForm
                baselineContent={latestSignedDocument.content}
                flashingField={flashingField}
                historyRequirements={detail.clinicalHistory}
                content={activeRevisionDraft ?? latestSignedDocument.content}
                formName={messages.clinicalDocumentRevisionForm}
                idPrefix={`clinical-document-revision-${latestSignedDocument.compositionId}`}
                includeRevisionReason
                key={`${detail.caseId}:${latestSignedDocument.compositionId}:${detail.clinicalDocument?.draft?.version ?? 0}`}
                locale={locale}
                messages={messages}
                {...(detail.encounter.status === 'in-progress' && actions.save !== undefined ? {
                  onSaveDraft: (document: ClinicalDocumentContent) => {
                    onDocumentChange(document)
                    actions.save?.onSubmit(document)
                  },
                  saveDraftLabel: locale === 'zh-CN' ? '保存修订草稿' : 'Save revision draft',
                  saveDraftPending: actions.save.pending,
                  ...(hasPendingRevisionDraft ? {
                    discardDraftLabel: locale === 'zh-CN' ? '放弃修订草稿' : 'Discard revision draft',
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
                  reason,
                })}
                pending={actions.revise.pending}
                pendingLabel={messages.revisingClinicalDocument}
                submitLabel={messages.submitClinicalDocumentRevision}
                updates={updates}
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
          <section aria-labelledby="signed-clinical-document-history-heading" className="flex min-w-0 flex-col gap-3 border-t pt-5" key={detail.caseId}>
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
          </section>
        </>
      ) : (
        <>
          {actions.cancelSign?.error == null ? null : <ErrorAlert title={messages.operationFailed}
            message={getWorkspaceErrorMessage(actions.cancelSign.error, messages)} />}
          <form
            aria-label={messages.structuredClinicalDocument}
            className="flex flex-col gap-3"
            onSubmit={event => {
              event.preventDefault()
              actions.prepareSign.onSubmit(workingDocument)
            }}
          >
            <ClinicalRecordEditor
              caseId={detail.caseId}
              fieldProvenance={fieldProvenance}
              flashingField={flashingField}
              historyRequirements={detail.clinicalHistory}
              disabled={preparing || cancelPending}
              content={workingDocument}
              idPrefix={`clinical-record-${detail.caseId}`}
              locale={locale}
              messages={messages}
              onChange={onDocumentChange}
              onRevertAmbientField={onRevertAmbientField}
              updates={updates}
            />
            {hideInlineActions ? null : <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
              {actions.save?.hasUnsavedChanges ? <p role="status" className="mr-auto text-sm text-muted-foreground">
                {messages.clinicalDocumentDraftUnsaved}
              </p> : null}
              {actions.save === undefined ? null : <Button disabled={actions.save.pending || preparing || cancelPending} onClick={() => actions.save?.onSubmit(workingDocument)} type="button" variant="outline">
                {messages.saveClinicalDocumentDraft}
              </Button>}
              <Button disabled={preparing || cancelPending} type="submit" variant="outline">
                {actions.prepareSign.pending
                  ? <RefreshCwIcon aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                  : <FileSignatureIcon aria-hidden="true" data-icon="inline-start" />}
                {actions.prepareSign.pending ? messages.signingClinicalRecord : messages.signClinicalRecord}
              </Button>
            </div>}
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
            <AlertDialogContent className="sm:max-w-2xl">
              <AlertDialogHeader>
                <AlertDialogTitle>{messages.confirmClinicalRecordSign}</AlertDialogTitle>
                <AlertDialogDescription>{messages.clinicalDocumentSignDescription}</AlertDialogDescription>
              </AlertDialogHeader>
              {currentPreview === undefined ? null : (
                <div className="flex max-h-[55vh] flex-col gap-3 overflow-y-auto">
                  <ClinicalDocumentContentView content={currentPreview.document.content} messages={messages} />
                  {actions.sign.error === null ? null : <ErrorAlert title={messages.operationFailed}
                    message={getWorkspaceErrorMessage(actions.sign.error, messages)} />}
                  {actions.cancelSign?.error == null ? null : <ErrorAlert title={messages.operationFailed}
                    message={getWorkspaceErrorMessage(actions.cancelSign.error, messages)} />}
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
    </section>
  )
}

const editorGridClassName = 'grid grid-cols-1 gap-4 @min-[640px]/case-content:grid-cols-2'
const revisionGridClassName = 'grid grid-cols-1 gap-3 @min-[768px]/case-content:grid-cols-2'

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
  fullSpan?: boolean | undefined
}

function ClinicalRecordEditor({
  caseId,
  content,
  disabled,
  fieldProvenance,
  flashingField,
  idPrefix,
  locale,
  messages,
  onChange,
  onRevertAmbientField,
  updates,
  historyRequirements,
}: {
  caseId: string
  fieldProvenance?: Record<string, AmbientFieldProvenance> | undefined
  flashingField?: AmbientClinicalDocumentFieldKey | null | undefined
  historyRequirements: ClinicalHistoryRequirements | undefined
  content: ClinicalDocumentContent
  disabled: boolean
  idPrefix: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onChange: (document: ClinicalDocumentContent) => void
  onRevertAmbientField?: ((field: AmbientClinicalDocumentFieldKey, previousValue: string, updatedAt?: string) => void) | undefined
  updates: ClinicalDocumentUpdates | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const leadingFields: EditorFieldSpec[] = [
    { field: 'chiefComplaint', label: messages.chiefComplaint, maxLength: 1_000, multiline: false, fullSpan: true },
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
    { field: 'followUp', label: messages.followUp, maxLength: 4_000, multiline: true, fullSpan: true },
  ]
  const renderField = ({ field, label, maxLength, multiline, fullSpan }: EditorFieldSpec, collapseAction: ReactNode = null) => {
    const id = `${idPrefix}-${field}`
    const value = content[field] ?? ''
    const reproductiveHistory = field === 'menstrualHistory' || field === 'obstetricHistory'
    const optional = field === 'familyHistory' || field === 'allergyHistory' || field === 'auxiliaryExamination'
      || reproductiveHistory && !isReproductiveHistoryRequired(historyRequirements, field)
    const trailing = field === 'obstetricHistory' ? collapseAction : null
    const prov = fieldProvenance?.[field]
    const activeProv = !disabled && prov !== undefined && prov.status === 'active' ? prov : undefined
    const isFlashing = flashingField === field
    return (
      <Field
        key={field}
        data-ambient-field-highlighted={isFlashing ? 'true' : undefined}
        data-clinical-document-field={field}
        className={cn(
          'flex flex-col gap-1.5',
          fullSpan && 'col-span-full',
          isFlashing && '-m-1.5 rounded-md bg-info/5 p-1.5 ring-2 ring-info/70 transition-all',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 in-data-[agent-draft-source]:pe-14">
          <ClinicalFieldLabel
            htmlFor={id}
            label={label}
            muted={reproductiveHistory && historyRequirements?.showByDefault === false}
            required={!optional}
          />
          {updates?.fields[field] !== undefined || activeProv !== undefined || trailing != null ? (
            <div className="flex flex-wrap items-center gap-1">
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
              {updates?.fields[field] === undefined ? null : <span className="clinical-document-update-label" role="status">{messages.clinicalDocumentFieldUpdated}</span>}
              {trailing}
            </div>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <ClinicalDocumentUpdateControl field={field} updates={updates}>
            {multiline ? (
              <Textarea
                disabled={disabled}
                className="min-h-[4.5rem] resize-y"
                id={id}
                maxLength={maxLength}
                minLength={optional ? undefined : reproductiveHistory ? 1 : 2}
                onChange={event => onChange({ ...content, [field]: event.currentTarget.value })}
                required={!optional}
                value={value}
              />
            ) : (
              <Input
                disabled={disabled}
                id={id}
                maxLength={maxLength}
                minLength={optional ? undefined : 2}
                onChange={event => onChange({ ...content, [field]: event.currentTarget.value })}
                required={!optional}
                value={value}
              />
            )}
          </ClinicalDocumentUpdateControl>
        </div>
      </Field>
    )
  }
  return (
    <FieldGroup className={editorGridClassName}>
      {leadingFields.map(spec => renderField(spec))}
      <ReproductiveHistoryGroup
        key={`${idPrefix}-reproductive`}
        collapsible={historyRequirements?.showByDefault === false}
        disabled={disabled}
        gridClassName={editorGridClassName}
        hasContent={hasReproductiveHistoryContent(content)}
        messages={messages}
      >
        {collapseAction => reproductiveFields.map(spec => renderField(spec, collapseAction))}
      </ReproductiveHistoryGroup>
      {trailingFields.map(spec => renderField(spec))}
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
  minHeightClass?: string | undefined
  fullSpan?: boolean | undefined
  required?: boolean | undefined
}

function ClinicalDocumentForm({
  baselineContent,
  flashingField,
  historyRequirements,
  content,
  discardDraftLabel,
  formName,
  idPrefix,
  includeRevisionReason = false,
  locale,
  messages,
  onDiscardDraft,
  onSaveDraft,
  onSubmit,
  pending,
  pendingLabel,
  saveDraftLabel,
  saveDraftPending = false,
  submitLabel,
  updates,
}: {
  baselineContent?: ClinicalDocumentContent | undefined
  flashingField?: AmbientClinicalDocumentFieldKey | null | undefined
  historyRequirements: ClinicalHistoryRequirements | undefined
  content: ClinicalDocumentContent
  discardDraftLabel?: string | undefined
  formName: string
  idPrefix: string
  includeRevisionReason?: boolean
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onDiscardDraft?: (() => void) | undefined
  onSaveDraft?: ((document: ClinicalDocumentContent) => void) | undefined
  onSubmit: (document: ClinicalDocumentContent, reason: string) => void
  pending: boolean
  pendingLabel: string
  saveDraftLabel?: string | undefined
  saveDraftPending?: boolean | undefined
  submitLabel: string
  updates?: ClinicalDocumentUpdates | undefined
}): React.JSX.Element {
  const formRef = useRef<HTMLFormElement>(null)
  const previousContentRef = useRef(content)
  const [reasonText, setReasonText] = useState('')
  const [draftValues, setDraftValues] = useState<ClinicalDocumentContent>(() => content)
  useEffect(() => {
    if (hasClinicalDocumentContentDifference(previousContentRef.current, content)) {
      previousContentRef.current = content
      setDraftValues(content)
    }
  }, [content])

  const leadingFields: RevisionFieldSpec[] = [
    { field: 'chiefComplaint', idSuffix: 'chief-complaint', label: messages.chiefComplaint, maxLength: 1_000, minLength: 2, fullSpan: true, required: true },
    { field: 'historyOfPresentIllness', idSuffix: 'history', label: messages.historyOfPresentIllness, maxLength: 5_000, minLength: 2, minHeightClass: 'min-h-20', required: true },
    { field: 'priorMedicalHistory', idSuffix: 'prior-history', label: messages.priorMedicalHistory, maxLength: 4_000, minLength: 2, required: true },
    { field: 'familyHistory', idSuffix: 'familyHistory', label: messages.familyHistory, maxLength: 4_000, required: false },
    { field: 'allergyHistory', idSuffix: 'allergyHistory', label: messages.allergyHistory, maxLength: 4_000, required: false },
  ]
  const trailingFields: RevisionFieldSpec[] = [
    { field: 'physicalExamination', idSuffix: 'examination', label: messages.physicalExamination, maxLength: 4_000, minLength: 2, required: true },
    { field: 'auxiliaryExamination', idSuffix: 'auxiliary', label: messages.auxiliaryExamination, maxLength: 4_000, required: false },
    { field: 'assessment', idSuffix: 'assessment', label: messages.assessment, maxLength: 4_000, minLength: 2, required: true },
    { field: 'disposition', idSuffix: 'disposition', label: messages.disposition, maxLength: 4_000, minLength: 2, required: true },
    { field: 'followUp', idSuffix: 'follow-up', label: messages.followUp, maxLength: 4_000, minLength: 2, fullSpan: true, required: true },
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
    return (
      <Field
        key={spec.field}
        assistedEnabled={revised}
        className={cn(
          'flex flex-col gap-1.5',
          spec.fullSpan && 'col-span-full',
          isFlashing && '-m-1.5 rounded-md bg-info/5 p-1.5 ring-2 ring-info/70 transition-all',
        )}
        data-ambient-field-highlighted={isFlashing ? 'true' : undefined}
        data-clinical-document-field={spec.field}
        data-clinical-document-revised={revised ? 'true' : undefined}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 in-data-[agent-draft-source]:pe-14">
          <ClinicalFieldLabel
            htmlFor={id}
            label={spec.label}
            muted={options.muted}
            required={spec.required === true}
          />
          {hasLiveUpdate || revised || trailing != null ? (
            <div className="flex flex-wrap items-center gap-1">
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
                  {locale === 'zh-CN' ? '已修订' : 'Revised'}
                </Badge>
              ) : null}
              {trailing}
            </div>
          ) : null}
        </div>
        <ClinicalDocumentUpdateControl field={spec.field} updates={updates}>
          <Textarea
            className={cn(
              spec.minHeightClass,
              revised && 'border-info/60 bg-info/5',
            )}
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
            value={value}
          />
        </ClinicalDocumentUpdateControl>
      </Field>
    )
  }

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
        {leadingFields.map(spec => renderRevisionField(spec))}
        <ReproductiveHistoryGroup
          key={`${idPrefix}-reproductive`}
          collapsible={historyRequirements?.showByDefault === false}
          disabled={pending}
          gridClassName={revisionGridClassName}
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
                required,
              },
              {
                muted: historyRequirements?.showByDefault === false,
                trailing: field === 'obstetricHistory' ? collapseAction : null,
              },
            )
          })}
        </ReproductiveHistoryGroup>
        {trailingFields.map(spec => renderRevisionField(spec))}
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
