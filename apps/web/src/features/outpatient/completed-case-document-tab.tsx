import type { DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { CheckCircleIcon, GitCompareArrowsIcon, PrinterIcon } from 'lucide-react'
import { useState } from 'react'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  ClinicalDocumentZoomControl,
  DEFAULT_EMR_PAPER_ZOOM,
  formatPaperDiagnosisLine,
  getEmrPaperZoomStyle,
  sortDiagnosesPrimaryFirst,
  type EmrPaperZoomPercent,
} from './clinical-document-paper.tsx'
import { patientAge } from './patient-summary.tsx'
import {
  COMPLETED_DOCUMENT_FIELDS,
  isStructuredDocumentContent,
  sortClinicalDocumentsLatestFirst,
  type CompletedClinicalDocument,
} from './completed-case-governance-model.ts'
import { formatCompletedClock, formatCompletedDateTime } from './completed-case-visual-primitives.tsx'
import { CompletedCaseEmptyDocumentHint } from './completed-case-overview-tab.tsx'

export type CompletedDocumentViewMode = 'paper' | 'matrix'

export function CompletedCaseDocumentTab({
  defaultMode = 'paper',
  detail,
  locale,
  mode: controlledMode,
  onModeChange,
}: {
  defaultMode?: CompletedDocumentViewMode
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  mode?: CompletedDocumentViewMode
  onModeChange?: (mode: CompletedDocumentViewMode) => void
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const sortedDocs = sortClinicalDocumentsLatestFirst(detail.clinicalDocuments)
  const [internalMode, setInternalMode] = useState<CompletedDocumentViewMode>(defaultMode)
  const [selectedDocId, setSelectedDocId] = useState<string | undefined>(sortedDocs[0]?.compositionId)
  const [diffEnabled, setDiffEnabled] = useState(false)
  const [zoomPercent, setZoomPercent] = useState<EmrPaperZoomPercent>(DEFAULT_EMR_PAPER_ZOOM)

  const mode = controlledMode ?? internalMode
  const setMode = (next: CompletedDocumentViewMode) => {
    setInternalMode(next)
    onModeChange?.(next)
  }

  if (sortedDocs.length === 0) {
    return <CompletedCaseEmptyDocumentHint locale={locale} />
  }

  const activeDoc = sortedDocs.find(doc => doc.compositionId === selectedDocId) ?? sortedDocs[0]!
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

  const activeDiagnoses = detail.diagnosis === undefined
    ? []
    : sortDiagnosesPrimaryFirst(detail.diagnosis.entries)
        .filter(entry => entry.verificationStatus !== 'refuted')
        .map(entry => ({
          catalogItemId: entry.catalogItemId ?? entry.code,
          code: entry.code,
          display: entry.display,
          note: entry.note,
          role: entry.role,
          verificationStatus: entry.verificationStatus,
        }))

  const age = patientAge(detail.patient.birthDate)
  const genderKey = detail.patient.gender ? (`gender_${detail.patient.gender}` as 'gender_male') : undefined
  const genderLabel = genderKey !== undefined && genderKey in messages ? messages[genderKey] : (detail.patient.gender ?? '—')
  const ageLabel = age === undefined ? '—' : messages.patientAge.replace('{age}', String(age))

  return (
    <div className="flex min-w-0 flex-col gap-3" data-composition-id={activeDoc.compositionId}>
      {/* Compact Document Governance Toolbar */}
      <div className="cm-emr-print-hide flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={zh ? '病历版本选择' : 'Document versions'}>
            {sortedDocs.map((doc, index) => {
              const selected = doc.compositionId === activeDoc.compositionId
              return (
                <Button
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

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<CompletedDocumentViewMode>
            aria-label={zh ? '病历展示模式' : 'Document view mode'}
            onValueChange={value => { if (value === 'paper' || value === 'matrix') setMode(value) }}
            value={mode}
          >
            <SegmentedControlItem value="paper">{zh ? 'A4 公文视图' : 'A4 paper'}</SegmentedControlItem>
            <SegmentedControlItem value="matrix">{zh ? '结构化字段矩阵' : 'Field matrix'}</SegmentedControlItem>
          </SegmentedControl>

          {mode === 'paper' ? (
            <>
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
                <PrinterIcon aria-hidden="true" className="size-3.5" />
                {zh ? '打印' : 'Print'}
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
          <Badge className="font-mono text-[11px]" variant="outline">Provenance/{activeDoc.provenanceId}</Badge>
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
        <div className="cm-emr-stage">
          <article
            aria-label={zh ? '门急诊病历 A4 公文单' : 'Outpatient medical record A4 sheet'}
            className="cm-emr-paper cm-emr-paper--clean"
            data-clinical-document-paper="printable"
            data-emr-paper-zoom={String(zoomPercent)}
            style={getEmrPaperZoomStyle(zoomPercent)}
          >
            <header className="cm-emr-header">
              <div className="cm-emr-hospital">{zh ? 'ClinMesh 医疗中心' : 'ClinMesh Medical Center'}</div>
              <div className="cm-emr-subtitle">{zh ? '门诊病历' : 'Outpatient Medical Record'}</div>
              <div className="cm-emr-print-hide absolute top-0 right-0">
                <Badge variant="success">
                  {zh ? `第 ${activeDoc.revisionNumber} 版已归档` : `v${activeDoc.revisionNumber} archived`}
                </Badge>
              </div>
            </header>

            <div aria-label={zh ? '患者就诊信息' : 'Patient visit metadata'} className="cm-emr-meta-grid" role="group">
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '姓名：' : 'Name: '}</span>
                <span className="cm-emr-meta-val">{detail.patient.name}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '性别：' : 'Sex: '}</span>
                <span className="cm-emr-meta-val">{genderLabel}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '年龄：' : 'Age: '}</span>
                <span className="cm-emr-meta-val tabular-nums">{ageLabel}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '患者号：' : 'Patient #: '}</span>
                <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{detail.patient.identifier}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '出生日期：' : 'DOB: '}</span>
                <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{detail.patient.birthDate ?? '—'}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '就诊状态：' : 'Status: '}</span>
                <span className="cm-emr-meta-val">{messages.encounterCompleted}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '签署时间：' : 'Signed: '}</span>
                <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{formatCompletedDateTime(activeDoc.signedAt, locale)}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '完诊时间：' : 'Completed: '}</span>
                <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{formatCompletedDateTime(detail.completedAt, locale)}</span>
              </div>
              <div className="cm-emr-meta-cell">
                <span className="cm-emr-meta-key">{zh ? '文书版本：' : 'Version: '}</span>
                <span className="cm-emr-meta-val font-mono text-xs tabular-nums">v{activeDoc.revisionNumber}</span>
              </div>
            </div>
            <hr className="cm-emr-divider" />

            <div className="cm-emr-body">
              {isStructuredDocumentContent(activeDoc.content) ? (
                <>
                  {COMPLETED_DOCUMENT_FIELDS.slice(0, 9).map(field => {
                    const value = (activeDoc.content as Record<string, string | undefined>)[field.key] ?? ''
                    if (field.femaleOnly && detail.patient.gender !== 'female' && value.trim().length === 0) return null
                    const oldValue = showDiff && previousDoc !== undefined && isStructuredDocumentContent(previousDoc.content)
                      ? ((previousDoc.content as Record<string, string | undefined>)[field.key] ?? '')
                      : value
                    return (
                      <PaperFieldRow
                        changed={showDiff && changedFieldKeys.has(field.key)}
                        key={field.key}
                        label={zh ? field.labelZh : field.labelEn}
                        notRecordedLabel={messages.clinicalHistoryNotRecorded}
                        oldValue={oldValue}
                        value={value}
                      />
                    )
                  })}

                  {activeDiagnoses.length === 0 ? null : (
                    <div className="cm-emr-row">
                      <div className="cm-emr-row-layout flex items-start gap-1.5">
                        <span className="cm-emr-label-col">
                          {zh ? '印象诊断：' : 'Impression: '}
                        </span>
                        <div className="min-w-0 flex-1 space-y-0.5">
                          {activeDiagnoses.map((entry, idx) => (
                            <div key={`${entry.code}:${idx}`}>{formatPaperDiagnosisLine(entry, idx, locale)}</div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {COMPLETED_DOCUMENT_FIELDS.slice(9).map(field => {
                    const value = (activeDoc.content as Record<string, string | undefined>)[field.key] ?? ''
                    const oldValue = showDiff && previousDoc !== undefined && isStructuredDocumentContent(previousDoc.content)
                      ? ((previousDoc.content as Record<string, string | undefined>)[field.key] ?? '')
                      : value
                    return (
                      <PaperFieldRow
                        changed={showDiff && changedFieldKeys.has(field.key)}
                        key={field.key}
                        label={zh ? field.labelZh : field.labelEn}
                        notRecordedLabel={messages.clinicalHistoryNotRecorded}
                        oldValue={oldValue}
                        value={value}
                      />
                    )
                  })}
                </>
              ) : (
                <>
                  <PaperFieldRow
                    changed={showDiff && changedFieldKeys.has('assessment')}
                    label={messages.assessment}
                    notRecordedLabel={messages.clinicalHistoryNotRecorded}
                    oldValue={showDiff && previousDoc !== undefined && !isStructuredDocumentContent(previousDoc.content) ? previousDoc.content.assessment : activeDoc.content.assessment}
                    value={activeDoc.content.assessment}
                  />
                  <PaperFieldRow
                    changed={showDiff && changedFieldKeys.has('plan')}
                    label={messages.clinicalPlan}
                    notRecordedLabel={messages.clinicalHistoryNotRecorded}
                    oldValue={showDiff && previousDoc !== undefined && !isStructuredDocumentContent(previousDoc.content) ? previousDoc.content.plan : activeDoc.content.plan}
                    value={activeDoc.content.plan}
                  />
                </>
              )}
            </div>

            <div aria-label={zh ? '电子签章栏' : 'Electronic signature block'} className="cm-emr-sign-grid" role="group">
              <div className="cm-emr-sign-cell cm-emr-sign-blank">
                <span className="inline-flex items-center gap-1.5 font-sans text-xs font-medium text-success">
                  <CheckCircleIcon aria-hidden="true" className="size-3.5" />
                  {zh
                    ? `电子病历已签章归档（第 ${activeDoc.revisionNumber} 版）`
                    : `Archived electronic signature (v${activeDoc.revisionNumber})`}
                </span>
              </div>
              <div className="cm-emr-sign-cell justify-end gap-1.5">
                <span>{messages.signedAt}{zh ? '：' : ': '}</span>
                <span className="font-mono text-xs tabular-nums">{formatCompletedDateTime(activeDoc.signedAt, locale)}</span>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-dashed pt-2.5 font-mono text-[11px] text-muted-foreground">
              <span>Composition/{activeDoc.compositionId}</span>
              <span>Bundle/{activeDoc.bundleId}</span>
              <span>Provenance/{activeDoc.provenanceId}</span>
            </div>
          </article>
        </div>
      )}
    </div>
  )
}

function PaperFieldRow({
  changed,
  label,
  notRecordedLabel,
  oldValue,
  value,
}: {
  changed: boolean
  label: string
  notRecordedLabel: string
  oldValue: string
  value: string
}): React.JSX.Element {
  return (
    <div
      className={cn(
        'cm-emr-row',
        changed && 'cm-emr-row--revised',
      )}
    >
      <div className="cm-emr-row-layout flex items-start gap-1.5">
        <span className="cm-emr-label-col">{label}：</span>
        <div className="min-w-0 flex-1">
        {changed ? (
          <div className="flex flex-col gap-1">
            <span className="inline-block whitespace-pre-wrap break-words rounded bg-destructive/15 px-1.5 py-0.5 text-destructive line-through">
              {oldValue.trim() || notRecordedLabel}
            </span>
            <span className="inline-block whitespace-pre-wrap break-words rounded bg-success/15 px-1.5 py-0.5 text-success">
              {value.trim() || notRecordedLabel}
            </span>
          </div>
        ) : value.trim().length > 0 ? (
          <span className="whitespace-pre-wrap break-words text-foreground">{value}</span>
        ) : (
          <span className="text-muted-foreground">{notRecordedLabel}</span>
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

  const rows = isStructuredDocumentContent(activeDoc.content)
    ? COMPLETED_DOCUMENT_FIELDS.map(field => {
        const applicable = !field.femaleOnly || detail.patient.gender === 'female'
        const val = ((activeDoc.content as Record<string, string | undefined>)[field.key] ?? '').trim()
        const oldVal = previousDoc !== undefined && isStructuredDocumentContent(previousDoc.content)
          ? ((previousDoc.content as Record<string, string | undefined>)[field.key] ?? '').trim()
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
    : [
        {
          applicable: true,
          fhirMapping: 'Composition.section[assessment] · LOINC 51848-0',
          isChanged: previousDoc !== undefined && changedFieldKeys.has('assessment'),
          key: 'assessment',
          label: messages.assessment,
          oldVal: previousDoc !== undefined && !isStructuredDocumentContent(previousDoc.content) ? previousDoc.content.assessment.trim() : activeDoc.content.assessment.trim(),
          required: true,
          val: activeDoc.content.assessment.trim(),
        },
        {
          applicable: true,
          fhirMapping: 'Composition.section[plan] · LOINC 18776-5',
          isChanged: previousDoc !== undefined && changedFieldKeys.has('plan'),
          key: 'plan',
          label: messages.clinicalPlan,
          oldVal: previousDoc !== undefined && !isStructuredDocumentContent(previousDoc.content) ? previousDoc.content.plan.trim() : activeDoc.content.plan.trim(),
          required: true,
          val: activeDoc.content.plan.trim(),
        },
      ]

  return (
    <Card className="shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
        <CardTitle className="text-sm font-semibold">
          {zh ? '结构化病历字段契约矩阵' : 'Structured clinical document field matrix'}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge className="font-mono text-[11px]" variant="info">Composition/{activeDoc.compositionId}</Badge>
          <Badge className="font-mono text-[11px]" variant="secondary">Bundle/{activeDoc.bundleId}</Badge>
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
                  <TableCell className="font-medium whitespace-nowrap">{row.label}</TableCell>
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
                  <TableCell className="font-mono text-[11px] text-muted-foreground">{row.fhirMapping}</TableCell>
                  <TableCell className="max-w-md whitespace-pre-wrap break-words text-xs leading-relaxed">
                    {row.isChanged ? (
                      <div className="flex flex-col gap-1">
                        <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-destructive line-through">- {row.oldVal || '—'}</span>
                        <span className="rounded bg-success/15 px-1.5 py-0.5 text-success">+ {row.val || '—'}</span>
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
