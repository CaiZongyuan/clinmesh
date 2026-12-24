import type { DoctorCompletedCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { FileTextIcon, GitCompareArrowsIcon, PrinterIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  buildOutpatientPaperMeta,
  ClinicalDocumentPaperContentBody,
  ClinicalDocumentPaperDiagnosisSection,
  ClinicalDocumentPaperFrame,
  ClinicalDocumentZoomControl,
  DEFAULT_EMR_PAPER_ZOOM,
  extractCompletedCasePaperDiagnoses,
  printPaperElement,
  type EmrPaperZoomPercent,
} from './clinical-document-paper.tsx'
import {
  COMPLETED_DOCUMENT_FIELDS,
  isStructuredDocumentContent,
  sortClinicalDocumentsLatestFirst,
  type CompletedClinicalDocument,
} from './completed-case-governance-model.ts'
import { formatCompletedClock } from './completed-case-visual-primitives.tsx'

export type CompletedDocumentViewMode = 'paper' | 'matrix'

export function CompletedCaseDocumentTab({
  defaultMode = 'paper',
  detail,
  locale,
  mode: controlledMode,
  onModeChange,
  session,
}: {
  defaultMode?: CompletedDocumentViewMode
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  mode?: CompletedDocumentViewMode
  onModeChange?: (mode: CompletedDocumentViewMode) => void
  session: SessionContext
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const sortedDocs = sortClinicalDocumentsLatestFirst(detail.clinicalDocuments)
  const [internalMode, setInternalMode] = useState<CompletedDocumentViewMode>(defaultMode)
  const [selectedDocId, setSelectedDocId] = useState<string | undefined>(sortedDocs[0]?.compositionId)
  const [diffEnabled, setDiffEnabled] = useState(false)
  const [zoomPercent, setZoomPercent] = useState<EmrPaperZoomPercent>(DEFAULT_EMR_PAPER_ZOOM)
  const paperRef = useRef<HTMLElement>(null)

  const mode = controlledMode ?? internalMode
  const setMode = (next: CompletedDocumentViewMode) => {
    setInternalMode(next)
    onModeChange?.(next)
  }

  const activeDoc = sortedDocs.find(doc => doc.compositionId === selectedDocId) ?? sortedDocs[0]
  if (activeDoc === undefined) {
    return (
      <div className="flex items-center gap-2 rounded-md border bg-muted/25 p-4 text-sm text-muted-foreground">
        <FileTextIcon aria-hidden="true" className="size-4" />
        <span>{zh ? '本诊次暂无已签署病历文书。' : 'No signed clinical documents recorded.'}</span>
      </div>
    )
  }
  const hasMultipleVersions = sortedDocs.length > 1
  const previousDoc: CompletedClinicalDocument | undefined = hasMultipleVersions
    ? (sortedDocs.find(doc => doc.compositionId === activeDoc.revisionOfCompositionId)
      ?? sortedDocs.find(doc => doc.revisionNumber < activeDoc.revisionNumber))
    : undefined
  const showDiff = diffEnabled && previousDoc !== undefined

  const changedFieldKeys = new Set<string>()
  if (previousDoc !== undefined) {
    if (isStructuredDocumentContent(activeDoc.content) && isStructuredDocumentContent(previousDoc.content)) {
      for (const field of COMPLETED_DOCUMENT_FIELDS) {
        if ((activeDoc.content[field.key] ?? '').trim() !== (previousDoc.content[field.key] ?? '').trim()) {
          changedFieldKeys.add(field.key)
        }
      }
    } else if (!isStructuredDocumentContent(activeDoc.content) && !isStructuredDocumentContent(previousDoc.content)) {
      if (activeDoc.content.assessment.trim() !== previousDoc.content.assessment.trim()) changedFieldKeys.add('assessment')
      if (activeDoc.content.plan.trim() !== previousDoc.content.plan.trim()) changedFieldKeys.add('plan')
    }
  }

  const completedDiagnoses = extractCompletedCasePaperDiagnoses(detail)
  const completedPaperMeta = buildOutpatientPaperMeta({ locale, session })

  return (
    <div className="flex min-w-0 flex-col gap-3" data-composition-id={activeDoc.compositionId}>
      {/* Compact Document Governance Toolbar */}
      <div className="cm-emr-print-hide flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div aria-label={zh ? '病历版本选择' : 'Document versions'} className="flex flex-wrap items-center gap-1" role="group">
            {sortedDocs.map((doc, index) => {
              const selected = doc.compositionId === activeDoc.compositionId
              return (
                <Button
                  aria-pressed={selected}
                  key={doc.compositionId}
                  onClick={() => {
                    setSelectedDocId(doc.compositionId)
                    if (doc.revisionNumber <= 1) setDiffEnabled(false)
                  }}
                  size="xs"
                  type="button"
                  variant={selected ? 'secondary' : 'ghost'}
                >
                  {zh
                    ? `第 ${doc.revisionNumber} 次签署${index === 0 ? ' (当前生效)' : ''}`
                    : `${messages.documentVersion} ${doc.revisionNumber}${index === 0 ? ' (Active)' : ''}`}
                </Button>
              )
            })}
          </div>

          <Button
            aria-pressed={showDiff}
            disabled={previousDoc === undefined}
            onClick={() => setDiffEnabled(current => !current)}
            size="xs"
            type="button"
            variant={showDiff ? 'secondary' : 'outline'}
          >
            <GitCompareArrowsIcon aria-hidden="true" className="size-3.5" />
            {showDiff
              ? (zh ? `已开启 Diff (${changedFieldKeys.size} 项变更)` : `Diff active (${changedFieldKeys.size})`)
              : (zh ? `对比修订差异 (${changedFieldKeys.size})` : `Compare diff (${changedFieldKeys.size})`)}
          </Button>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="max-w-full min-w-0 overflow-x-auto">
            <SegmentedControl<CompletedDocumentViewMode>
              aria-label={zh ? '病历展示模式' : 'Document view mode'}
              onValueChange={value => { if (value === 'paper' || value === 'matrix') setMode(value) }}
              value={mode}
            >
              <SegmentedControlItem value="paper">{zh ? 'A4 公文视图' : 'A4 paper'}</SegmentedControlItem>
              <SegmentedControlItem value="matrix">{zh ? '结构化字段矩阵' : 'Field matrix'}</SegmentedControlItem>
            </SegmentedControl>
          </div>

          {mode === 'paper' ? (
            <>
              <ClinicalDocumentZoomControl
                locale={locale}
                onChange={setZoomPercent}
                value={zoomPercent}
              />
              <Button
                onClick={() => printPaperElement(paperRef.current)}
                size="xs"
                type="button"
                variant="outline"
              >
                <PrinterIcon aria-hidden="true" data-icon="inline-start" />
                {zh ? '打印病历' : 'Print record'}
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Revision Reason & Provenance Banner */}
      {activeDoc.revisionReason === undefined && !showDiff ? null : (
        <div className="cm-emr-print-hide flex flex-wrap items-center justify-between gap-2 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs">
          <div className="flex min-w-0 flex-col gap-0.5">
            {showDiff && previousDoc !== undefined ? (
              <span className="font-semibold text-info">
                {zh
                  ? `修订留痕比对：v${previousDoc.revisionNumber} (${formatCompletedClock(previousDoc.signedAt, locale) ?? '—'}) → v${activeDoc.revisionNumber} (${formatCompletedClock(activeDoc.signedAt, locale) ?? '—'}) · 共变更 ${changedFieldKeys.size} 项`
                  : `Amendment diff: v${previousDoc.revisionNumber} → v${activeDoc.revisionNumber} (${changedFieldKeys.size} changed)`}
              </span>
            ) : null}
            {activeDoc.revisionReason === undefined ? null : (
              <span className="whitespace-pre-wrap break-words text-foreground">
                <span className="font-medium text-muted-foreground">{messages.revisionReason}{zh ? '：' : ': '}</span>
                {activeDoc.revisionReason}
              </span>
            )}
          </div>
          <Badge className="font-mono text-xs" variant="outline">Provenance/{activeDoc.provenanceId}</Badge>
        </div>
      )}

      {mode === 'matrix' ? (
        <StructuredFieldMatrixView
          activeDoc={activeDoc}
          changedFieldKeys={changedFieldKeys}
          detail={detail}
          locale={locale}
          previousDoc={showDiff ? previousDoc : undefined}
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="cm-emr-stage">
            <ClinicalDocumentPaperFrame
              clean
              locale={locale}
              messages={messages}
              paperMeta={completedPaperMeta}
              paperRef={paperRef}
              patient={detail.patient}
              revisionNumber={activeDoc.revisionNumber}
              signed
              signedAt={activeDoc.signedAt}
              visitTime={activeDoc.signedAt}
              zoomPercent={zoomPercent}
            >
              {showDiff && previousDoc !== undefined ? (
                <PaperDiffContentBody
                  activeDoc={activeDoc}
                  changedFieldKeys={changedFieldKeys}
                  detail={detail}
                  diagnoses={completedDiagnoses}
                  locale={locale}
                  messages={messages}
                  previousDoc={previousDoc}
                />
              ) : (
                <ClinicalDocumentPaperContentBody
                  content={activeDoc.content}
                  diagnoses={completedDiagnoses}
                  locale={locale}
                  messages={messages}
                />
              )}
            </ClinicalDocumentPaperFrame>
          </div>

          <div className="cm-emr-print-hide flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed bg-muted/20 px-3 py-2 font-mono text-xs text-muted-foreground">
            <span>Composition/{activeDoc.compositionId}</span>
            <span>Bundle/{activeDoc.bundleId}</span>
            <span>Provenance/{activeDoc.provenanceId}</span>
          </div>
        </div>
      )}
    </div>
  )
}

function PaperDiffContentBody({
  activeDoc,
  changedFieldKeys,
  detail,
  diagnoses,
  locale,
  messages,
  previousDoc,
}: {
  activeDoc: CompletedClinicalDocument
  changedFieldKeys: ReadonlySet<string>
  detail: DoctorCompletedCaseDetail
  diagnoses: ReturnType<typeof extractCompletedCasePaperDiagnoses>
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  previousDoc: CompletedClinicalDocument
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  if (!isStructuredDocumentContent(activeDoc.content)) {
    const prevAssessment = !isStructuredDocumentContent(previousDoc.content) ? previousDoc.content.assessment : activeDoc.content.assessment
    const prevPlan = !isStructuredDocumentContent(previousDoc.content) ? previousDoc.content.plan : activeDoc.content.plan
    return (
      <>
        <PaperDiffFieldRow
          changed={changedFieldKeys.has('assessment')}
          label={messages.assessment}
          locale={locale}
          notRecordedLabel={messages.clinicalHistoryNotRecorded}
          oldValue={prevAssessment}
          value={activeDoc.content.assessment}
        />
        <PaperDiffFieldRow
          changed={changedFieldKeys.has('plan')}
          label={messages.clinicalPlan}
          locale={locale}
          notRecordedLabel={messages.clinicalHistoryNotRecorded}
          oldValue={prevPlan}
          value={activeDoc.content.plan}
        />
      </>
    )
  }

  const activeContent = activeDoc.content
  const previousContent = isStructuredDocumentContent(previousDoc.content) ? previousDoc.content : undefined

  const renderField = (field: (typeof COMPLETED_DOCUMENT_FIELDS)[number]) => {
    const value = activeContent[field.key] ?? ''
    if (field.femaleOnly && detail.patient.gender !== 'female' && value.trim().length === 0) return null
    const oldValue = previousContent?.[field.key] ?? value
    return (
      <PaperDiffFieldRow
        changed={changedFieldKeys.has(field.key)}
        key={field.key}
        label={zh ? field.labelZh : field.labelEn}
        locale={locale}
        notRecordedLabel={messages.clinicalHistoryNotRecorded}
        oldValue={oldValue}
        value={value}
      />
    )
  }

  return (
    <>
      {COMPLETED_DOCUMENT_FIELDS.slice(0, 9).map(renderField)}
      {diagnoses.length === 0 ? null : (
        <ClinicalDocumentPaperDiagnosisSection diagnoses={diagnoses} locale={locale} />
      )}
      {COMPLETED_DOCUMENT_FIELDS.slice(9).map(renderField)}
    </>
  )
}

function PaperDiffFieldRow({
  changed,
  label,
  locale,
  notRecordedLabel,
  oldValue,
  value,
}: {
  changed: boolean
  label: string
  locale: WorkspaceLocale
  notRecordedLabel: string
  oldValue: string
  value: string
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  return (
    <div className={cn('cm-emr-row', changed && 'cm-emr-row--revised')}>
      <div className="cm-emr-row-layout flex flex-col gap-0.5 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
        <span className="cm-emr-label-col">
          <span>{label}</span>
          <span aria-hidden="true">{zh ? '：' : ': '}</span>
        </span>
        <div className="min-w-0 flex-1">
          {changed ? (
            <div className="flex flex-col gap-1">
              <del className="cm-emr-print-hide inline-block whitespace-pre-wrap break-words rounded bg-destructive/15 px-1.5 py-0.5 text-destructive">
                {oldValue.trim() || notRecordedLabel}
              </del>
              <ins className="cm-emr-diff-ins inline-block whitespace-pre-wrap break-words rounded bg-success/15 px-1.5 py-0.5 text-success no-underline">
                {value.trim() || notRecordedLabel}
              </ins>
            </div>
          ) : value.trim().length > 0 ? (
            <p className="whitespace-pre-wrap break-words text-foreground">{value}</p>
          ) : (
            <p className="text-muted-foreground">{notRecordedLabel}</p>
          )}
        </div>
      </div>
    </div>
  )
}

function StructuredFieldMatrixView({
  activeDoc,
  changedFieldKeys,
  detail,
  locale,
  previousDoc,
}: {
  activeDoc: CompletedClinicalDocument
  changedFieldKeys: ReadonlySet<string>
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  previousDoc: CompletedClinicalDocument | undefined
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'

  const structuredPrev = previousDoc !== undefined && isStructuredDocumentContent(previousDoc.content)
    ? previousDoc.content
    : undefined
  let rows: Array<{
    applicable: boolean
    fhirMapping: string
    isChanged: boolean
    key: string
    label: string
    oldVal: string
    required: boolean
    val: string
  }>
  if (isStructuredDocumentContent(activeDoc.content)) {
    const structuredActive = activeDoc.content
    rows = COMPLETED_DOCUMENT_FIELDS.map(field => {
      const applicable = !field.femaleOnly || detail.patient.gender === 'female'
      const val = (structuredActive[field.key] ?? '').trim()
      const oldVal = structuredPrev !== undefined
        ? (structuredPrev[field.key] ?? '').trim()
        : val
      return {
        applicable,
        fhirMapping: `${field.fhirSection} · LOINC ${field.loinc}`,
        isChanged: previousDoc !== undefined && changedFieldKeys.has(field.key),
        key: field.key,
        label: zh ? field.labelZh : field.labelEn,
        oldVal,
        required: field.required,
        val,
      }
    })
  } else {
    const legacyActive = activeDoc.content
    const legacyPrev = previousDoc !== undefined && !isStructuredDocumentContent(previousDoc.content)
      ? previousDoc.content
      : undefined
    rows = [
      {
        applicable: true,
        fhirMapping: 'Composition.section[assessment] · LOINC 51848-0',
        isChanged: previousDoc !== undefined && changedFieldKeys.has('assessment'),
        key: 'assessment',
        label: messages.assessment,
        oldVal: legacyPrev !== undefined ? legacyPrev.assessment.trim() : legacyActive.assessment.trim(),
        required: true,
        val: legacyActive.assessment.trim(),
      },
      {
        applicable: true,
        fhirMapping: 'Composition.section[plan] · LOINC 18776-5',
        isChanged: previousDoc !== undefined && changedFieldKeys.has('plan'),
        key: 'plan',
        label: messages.clinicalPlan,
        oldVal: legacyPrev !== undefined ? legacyPrev.plan.trim() : legacyActive.plan.trim(),
        required: true,
        val: legacyActive.plan.trim(),
      },
    ]
  }

  return (
    <Card className="gap-0 py-0 shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
        <CardTitle className="text-sm font-semibold">
          {zh ? '结构化病历字段契约矩阵' : 'Structured clinical document field matrix'}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge className="font-mono text-xs" variant="info">Composition/{activeDoc.compositionId}</Badge>
          <Badge className="font-mono text-xs" variant="secondary">Bundle/{activeDoc.bundleId}</Badge>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <div className="min-w-0 overflow-x-auto">
          <Table className="min-w-[48rem]">
            <TableHeader>
              <TableRow>
                <TableHead>{zh ? '字段键 (Schema Key)' : 'Schema key'}</TableHead>
                <TableHead>{zh ? '临床数据元' : 'Clinical field'}</TableHead>
                <TableHead>{zh ? '约束' : 'Constraint'}</TableHead>
                <TableHead>{zh ? '采集态' : 'Status'}</TableHead>
                <TableHead className="text-right">{zh ? '字数' : 'Chars'}</TableHead>
                <TableHead>{zh ? 'FHIR / LOINC 映射' : 'FHIR / LOINC'}</TableHead>
                <TableHead>{zh ? '生效结构化内容' : 'Recorded value'}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(row => (
                <TableRow className={row.isChanged ? 'bg-warning/10' : undefined} key={row.key}>
                  <TableCell className="font-mono text-xs">{row.key}</TableCell>
                  <TableCell className="whitespace-nowrap font-medium">{row.label}</TableCell>
                  <TableCell>
                    {row.required ? (
                      <Badge variant="info">{zh ? '必填' : 'Required'}</Badge>
                    ) : (
                      <Badge variant="secondary">{row.applicable ? (zh ? '选填' : 'Optional') : (zh ? '不适用' : 'N/A')}</Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {row.val.length > 0 ? (
                      <Badge variant="success">{zh ? '已采集' : 'Captured'}</Badge>
                    ) : (
                      <Badge variant="outline">{row.applicable ? (zh ? '未记录' : 'Empty') : (zh ? '跳过' : 'Skipped')}</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">{row.val.length}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{row.fhirMapping}</TableCell>
                  <TableCell className="max-w-md whitespace-pre-wrap break-words text-xs leading-relaxed">
                    {row.isChanged ? (
                      <div className="flex flex-col gap-1">
                        <del className="rounded bg-destructive/15 px-1.5 py-0.5 text-destructive">- {row.oldVal || '—'}</del>
                        <ins className="rounded bg-success/15 px-1.5 py-0.5 text-success no-underline">+ {row.val || '—'}</ins>
                      </div>
                    ) : (
                      row.val || '—'
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}
