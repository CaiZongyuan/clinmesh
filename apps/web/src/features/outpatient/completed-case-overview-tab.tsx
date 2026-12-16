import type { ClinicalCatalog, DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  Clock3Icon,
  FileTextIcon,
  GitBranchIcon,
  PillIcon,
  StethoscopeIcon,
} from 'lucide-react'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { sortDiagnosesPrimaryFirst } from './diagnosis-role-control.tsx'
import { DiagnosisVerificationBadge } from './diagnosis-verification.tsx'
import {
  formatCompletedLabRawValue,
  isStructuredDocumentContent,
  sortClinicalDocumentsLatestFirst,
  type CompletedCaseGovernanceMetrics,
} from './completed-case-governance-model.ts'
import {
  CompletedMedicationSection,
  formatCompletedClock,
  LabRangeBar,
} from './completed-case-visual-primitives.tsx'
import { resolveCompletedMedicationHistory } from './prescription-history.tsx'

export type CompletedCaseTabId = 'overview' | 'document' | 'diagnostics' | 'diagnosis-med' | 'lineage'

export function CompletedCaseOverviewTab({
  catalog,
  detail,
  locale,
  metrics,
  onNavigateTab,
}: {
  catalog: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  metrics: CompletedCaseGovernanceMetrics
  onNavigateTab: (tab: CompletedCaseTabId, subOption?: 'matrix' | 'dag' | 'assets' | 'audit') => void
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const sortedDocs = sortClinicalDocumentsLatestFirst(detail.clinicalDocuments)
  const latestDoc = sortedDocs[0]
  const sortedDiagnoses = detail.diagnosis === undefined
    ? []
    : sortDiagnosesPrimaryFirst(detail.diagnosis.entries)
  const primaryDx = sortedDiagnoses[0]
  const otherDx = sortedDiagnoses.slice(1)

  const milestoneKinds = new Set([
    'consultation-recorded',
    'clinical-document-signed',
    'clinical-document-revised',
    'laboratory-report-issued',
    'laboratory-report-revised',
    'examination-report-issued',
    'imaging-report-issued',
    'pathology-report-issued',
    'diagnosis-confirmed',
    'prescription-issued',
    'prescription-withdrawn',
    'no-medication-confirmed',
    'no-medication-withdrawn',
    'encounter-completed',
  ])
  const sortedTimeline = [...detail.timeline].toSorted(
    (left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt),
  )
  const seenConsultation = { value: false }
  const keyMilestones = sortedTimeline.filter(event => {
    if (!milestoneKinds.has(event.kind)) return false
    if (event.kind === 'consultation-recorded') {
      if (seenConsultation.value) return false
      seenConsultation.value = true
    }
    return true
  }).slice(0, 10)

  const milestoneLabel = (kind: DoctorCompletedCaseDetail['timeline'][number]['kind']): string => {
    switch (kind) {
      case 'consultation-recorded':
        return zh ? `诊室问诊采集（${detail.consultation?.turns.length ?? 1} 轮）` : `Consultation (${detail.consultation?.turns.length ?? 1} turns)`
      case 'clinical-document-signed':
        return messages.timeline_clinicalDocumentSigned
      case 'clinical-document-revised':
        return messages.timeline_clinicalDocumentRevised
      case 'laboratory-report-issued':
        return messages.timeline_laboratoryReportIssued
      case 'laboratory-report-revised':
        return messages.timeline_laboratoryReportRevised
      case 'examination-report-issued':
        return messages.timeline_examinationReportIssued
      case 'imaging-report-issued':
        return messages.timeline_imagingReportIssued
      case 'pathology-report-issued':
        return messages.timeline_pathologyReportIssued
      case 'diagnosis-confirmed':
        return messages.timeline_diagnosisConfirmed
      case 'prescription-issued':
        return messages.timeline_prescriptionIssued
      case 'prescription-withdrawn':
        return messages.timeline_prescriptionWithdrawn
      case 'no-medication-confirmed':
        return messages.timeline_noMedicationConfirmed
      case 'no-medication-withdrawn':
        return messages.timeline_noMedicationWithdrawn
      case 'encounter-completed':
        return messages.timeline_encounterCompleted
      default:
        return kind
    }
  }

  return (
    <div className="grid grid-cols-1 items-start gap-3 @min-[820px]/case-content:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
      {/* Left 7 columns: Core clinical conclusions, abnormal findings & medication closure */}
      <div className="flex min-w-0 flex-col gap-3">
        {/* 1. Clinical Conclusions Card */}
        <Card className="shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
            <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
              <StethoscopeIcon aria-hidden="true" className="size-4 text-info" />
              <span>{zh ? '临床核心结论' : 'Clinical conclusions'}</span>
            </CardTitle>
            <div className="flex items-center gap-1.5">
              {detail.diagnosis === undefined ? null : (
                <Badge className="font-mono text-[11px]" variant="secondary">
                  {zh ? `诊断 v${detail.diagnosis.revisionNumber}` : `Dx v${detail.diagnosis.revisionNumber}`}
                </Badge>
              )}
              <Button onClick={() => onNavigateTab('document')} size="xs" type="button" variant="ghost">
                {zh ? '查看 A4 病历' : 'Open record'}
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </Button>
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 p-3.5">
            {primaryDx === undefined ? (
              <p className="text-xs text-muted-foreground">{messages.noDiagnosisConfirmation}</p>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-info/30 bg-info/10 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="success">{zh ? '#1 主诊断' : '#1 Primary'}</Badge>
                    <span className="text-sm font-semibold text-foreground">{primaryDx.display}</span>
                    <Badge className="font-mono text-[11px]" variant="outline">{primaryDx.code}</Badge>
                    <DiagnosisVerificationBadge locale={locale} status={primaryDx.verificationStatus} />
                  </div>
                  {primaryDx.note === undefined ? null : (
                    <span className="text-xs text-muted-foreground">{primaryDx.note}</span>
                  )}
                </div>

                {otherDx.length === 0 ? null : (
                  <div className="flex flex-wrap gap-1.5">
                    {otherDx.map(entry => (
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded border bg-muted/40 px-2 py-0.5 text-xs',
                          entry.verificationStatus === 'refuted' && 'opacity-65 line-through',
                        )}
                        key={entry.conditionId}
                      >
                        <span className="font-medium text-foreground">{entry.display}</span>
                        <span className="font-mono text-[11px] text-muted-foreground">{entry.code}</span>
                        <DiagnosisVerificationBadge locale={locale} status={entry.verificationStatus} />
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {latestDoc === undefined ? (
              <p className="border-t pt-2.5 text-xs text-muted-foreground">{messages.noSignedClinicalDocuments}</p>
            ) : isStructuredDocumentContent(latestDoc.content) ? (
              <div className="grid grid-cols-1 gap-x-4 gap-y-2.5 border-t pt-2.5 @min-[540px]/case-content:grid-cols-2">
                <SummaryFact label={messages.chiefComplaint} value={latestDoc.content.chiefComplaint} />
                <SummaryFact label={messages.assessment} value={latestDoc.content.assessment} />
                <SummaryFact label={messages.disposition} value={latestDoc.content.disposition} />
                <SummaryFact label={messages.followUp} value={latestDoc.content.followUp} />
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-x-4 gap-y-2.5 border-t pt-2.5 @min-[540px]/case-content:grid-cols-2">
                <SummaryFact label={messages.assessment} value={latestDoc.content.assessment} />
                <SummaryFact label={messages.clinicalPlan} value={latestDoc.content.plan} />
              </div>
            )}
          </CardContent>
        </Card>

        {/* 2. Abnormal & Critical Investigations Focus Card */}
        <Card className="shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
            <CardTitle className="flex flex-wrap items-center gap-1.5 text-sm font-semibold">
              <AlertTriangleIcon aria-hidden="true" className={cn('size-4', metrics.criticalCount > 0 ? 'text-destructive' : metrics.totalAbnormalCount > 0 ? 'text-warning' : 'text-success')} />
              <span>{zh ? '异常与关键检查聚焦' : 'Abnormal & key findings'}</span>
              {metrics.criticalCount > 0 ? (
                <Badge variant="destructive">{zh ? `危急值 ${metrics.criticalCount}` : `${metrics.criticalCount} critical`}</Badge>
              ) : null}
              {metrics.totalAbnormalCount > 0 ? (
                <Badge variant="warning">{zh ? `共 ${metrics.totalAbnormalCount} 项异常` : `${metrics.totalAbnormalCount} abnormal`}</Badge>
              ) : metrics.activeInvestigationCount > 0 ? (
                <Badge variant="success">{zh ? '未见异常项' : 'All within range'}</Badge>
              ) : null}
            </CardTitle>
            <Button onClick={() => onNavigateTab('diagnostics')} size="xs" type="button" variant="ghost">
              {zh ? `全部 ${metrics.activeInvestigationCount} 项检查` : `All ${metrics.activeInvestigationCount} tests`}
              <ArrowRightIcon aria-hidden="true" className="size-3" />
            </Button>
          </CardHeader>
          <CardContent className="flex flex-col gap-2.5 p-3.5">
            {metrics.totalAbnormalCount === 0 ? (
              <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                {metrics.activeInvestigationCount === 0 ? (
                  <span>{messages.noLaboratoryRequests}</span>
                ) : (
                  <>
                    <span>
                      {zh
                        ? `本诊次 ${metrics.activeInvestigationCount} 项有效医技检查均未见异常或危急标记。`
                        : `All ${metrics.activeInvestigationCount} active investigation(s) are within expected bounds.`}
                    </span>
                    {detail.laboratoryRequests.filter(r => r.report !== undefined).slice(0, 2).map(req => (
                      <p className="rounded border bg-muted/30 px-2.5 py-1.5 text-foreground" key={req.id}>
                        {req.report!.conclusion}
                      </p>
                    ))}
                  </>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {metrics.abnormalLabs.map(({ conclusion, requestId, result, serviceName }) => {
                  const isCritical = result.critical === true
                  const arrow = result.interpretation === 'high' ? ' ↑' : result.interpretation === 'low' ? ' ↓' : ''
                  const badgeText = result.interpretation === 'high'
                    ? messages.abnormalHigh
                    : result.interpretation === 'low'
                      ? messages.abnormalLow
                      : result.interpretation === 'normal'
                        ? messages.normal
                        : messages.abnormal
                  return (
                    <div
                      className={cn(
                        'grid grid-cols-1 items-center gap-2 rounded-md border px-3 py-2 @min-[580px]/case-content:grid-cols-[minmax(0,1.3fr)_minmax(0,0.9fr)_minmax(112px,1.1fr)]',
                        isCritical
                          ? 'border-destructive/40 border-l-[3px] border-l-destructive bg-destructive/10'
                          : 'border-l-[3px] border-l-warning bg-muted/30',
                      )}
                      key={`${requestId}:${result.observationId}`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold text-foreground">{result.display}</span>
                          {isCritical ? (
                            <Badge variant="destructive">{zh ? '危急值' : 'Critical'}</Badge>
                          ) : null}
                          <Badge variant={result.interpretation === 'normal' ? 'success' : 'warning'}>
                            {badgeText}
                          </Badge>
                        </div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {result.code} · {serviceName}
                        </div>
                        {typeof result.value !== 'number' && conclusion.trim().length > 0 ? (
                          <div className="mt-0.5 text-xs text-muted-foreground">{conclusion}</div>
                        ) : null}
                      </div>

                      <div className="flex flex-col">
                        <span className={cn('font-mono text-xs font-semibold tabular-nums', isCritical ? 'text-destructive' : 'text-warning')}>
                          {formatCompletedLabRawValue(result.value, locale)}
                          {result.unit?.display ? ` ${result.unit.display}` : ''}
                          {arrow}
                        </span>
                        <span className="font-mono text-[10.5px] text-muted-foreground">
                          {zh ? '参考 ' : 'Ref '}{result.referenceRange?.text ?? '—'}
                        </span>
                      </div>

                      <LabRangeBar locale={locale} result={result} />
                    </div>
                  )
                })}

                {metrics.abnormalNonLabs.map(item => (
                  <div
                    className="flex flex-col gap-1 rounded-md border border-l-[3px] border-l-warning bg-muted/30 px-3 py-2"
                    key={`${item.kind}:${item.requestId}`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="info">{item.kindLabel}</Badge>
                      <span className="text-xs font-semibold text-foreground">{item.title}</span>
                    </div>
                    <p className="text-xs text-foreground">{item.detail}</p>
                  </div>
                ))}
              </div>
            )}

            {metrics.totalLabResultCount > metrics.abnormalLabs.length ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
                <span>
                  {zh
                    ? `其余 ${metrics.totalLabResultCount - metrics.abnormalLabs.length} 项检验指标在参考范围内（报告已阅 ${metrics.acknowledgedInvestigationCount}/${metrics.activeInvestigationCount}）`
                    : `${metrics.totalLabResultCount - metrics.abnormalLabs.length} other lab result(s) within range (${metrics.acknowledgedInvestigationCount}/${metrics.activeInvestigationCount} acknowledged)`}
                </span>
                <Button onClick={() => onNavigateTab('diagnostics')} size="xs" type="button" variant="ghost">
                  {zh ? '展开全量指标' : 'View all results'}
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>

        {/* 3. Medication Conclusion & Closed-Loop Card */}
        <Card className="shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
            <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
              <PillIcon aria-hidden="true" className="size-4 text-info" />
              <span>{messages.medicationConclusion}</span>
            </CardTitle>
            <div className="flex items-center gap-1.5">
              {(() => {
                const medicationSummary = resolveCompletedMedicationHistory(detail.medicationConclusion)
                if (medicationSummary.revisions.length === 0) return null
                return (
                  <Badge className="font-mono text-[11px]" variant="secondary">
                    {zh ? `处方 v${medicationSummary.revisions.length}` : `Rx v${medicationSummary.revisions.length}`}
                  </Badge>
                )
              })()}
              <Button onClick={() => onNavigateTab('diagnosis-med')} size="xs" type="button" variant="ghost">
                {zh ? '诊断演进与处方详情' : 'Dx evolution & Rx'}
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </Button>
            </div>
          </CardHeader>
          <CardContent className="p-3.5">
            <CompletedMedicationSection catalog={catalog} detail={detail} locale={locale} />
          </CardContent>
        </Card>
      </div>

      {/* Right 5 columns: Data Governance Transformation Pipeline & Condensed Milestones */}
      <div className="flex min-w-0 flex-col gap-3">
        <Card className="shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
            <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
              <GitBranchIcon aria-hidden="true" className="size-4 text-info" />
              <span>{zh ? '结构化数据治理链路' : 'Structured governance pipeline'}</span>
            </CardTitle>
            <Badge className="font-mono text-[11px]" variant="info">Raw → FHIR R5</Badge>
          </CardHeader>
          <CardContent className="flex flex-col gap-1.5 p-3">
            <PipelineStepButton
              badge={zh ? `${detail.consultation?.turns.length ?? 0} 轮对话` : `${detail.consultation?.turns.length ?? 0} turns`}
              description={zh ? '非结构化医患原始语料收归审计溯源区，不淹没临床结论' : 'Raw clinician-patient dialogue preserved for provenance inspection'}
              onClick={() => onNavigateTab('lineage', 'audit')}
              stepNumber="1"
              title={zh ? '诊室问诊语料采集' : 'Raw consultation capture'}
            />
            <PipelineStepButton
              badge={latestDoc === undefined ? (zh ? '无文书' : 'None') : `v${latestDoc.revisionNumber} · ${metrics.filledApplicableFields}/${metrics.applicableFieldCount}`}
              badgeVariant="info"
              description={zh
                ? `Composition + Bundle + Provenance 不可变签章${detail.clinicalDocuments.length > 1 ? '（支持字段级 Diff）' : ''}`
                : `Immutable Composition + Bundle + Provenance${detail.clinicalDocuments.length > 1 ? ' (with field diff)' : ''}`}
              onClick={() => onNavigateTab('document', 'matrix')}
              stepNumber="2"
              title={zh ? '结构化病历签章归档' : 'Structured clinical document'}
            />
            <PipelineStepButton
              badge={zh
                ? `ICD-10 ${metrics.codedDiagnosisCount}/${metrics.totalDiagnosisCount} · 已阅 ${metrics.acknowledgedInvestigationCount}/${metrics.activeInvestigationCount}`
                : `ICD-10 ${metrics.codedDiagnosisCount}/${metrics.totalDiagnosisCount}`}
              badgeVariant="success"
              description={zh
                ? `${metrics.standardLabBadge ? `对齐 ${metrics.standardLabBadge}，` : ''}${metrics.totalLabResultCount} 条原子化 Observation 指标结构化落库`
                : `${metrics.totalLabResultCount} atomic Observation records normalized`}
              onClick={() => onNavigateTab('diagnostics')}
              stepNumber="3"
              title={zh ? '标准编码与医技闭环' : 'Terminology & closed-loop orders'}
            />
            <PipelineStepButton
              badge={zh ? `${metrics.resourceCount} FHIR 实体` : `${metrics.resourceCount} FHIR`}
              badgeVariant="success"
              done
              description={zh ? '支持交互式血缘图穿透与 4 张 SQL on FHIR v2 科研宽表实时投影' : 'Interactive lineage DAG and 4 SQL on FHIR v2 analytical views ready'}
              onClick={() => onNavigateTab('lineage', 'assets')}
              stepNumber="✓"
              title={zh ? 'FHIR R5 归档与宽表就绪' : 'FHIR R5 archive & SQL views'}
            />
          </CardContent>
        </Card>

        <Card className="shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
            <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
              <Clock3Icon aria-hidden="true" className="size-4 text-muted-foreground" />
              <span>{zh ? '关键诊疗节点' : 'Key milestones'}</span>
            </CardTitle>
            <Button onClick={() => onNavigateTab('lineage', 'audit')} size="xs" type="button" variant="ghost">
              {zh ? `完整 ${detail.timeline.length} 条审计` : `All ${detail.timeline.length} events`}
              <ArrowRightIcon aria-hidden="true" className="size-3" />
            </Button>
          </CardHeader>
          <CardContent className="p-3.5">
            {keyMilestones.length === 0 ? (
              <p className="text-xs text-muted-foreground">{zh ? '暂无记录节点' : 'No timeline milestones'}</p>
            ) : (
              <ol className="relative ml-1.5 flex flex-col gap-2.5 border-l pl-4">
                {keyMilestones.map((event, index) => (
                  <li className="relative flex flex-col gap-0.5" key={`${event.reference}:${event.kind}:${index}`}>
                    <span
                      aria-hidden="true"
                      className={cn(
                        'absolute top-1.5 -left-[1.31rem] size-2 rounded-full',
                        event.kind === 'encounter-completed' || event.kind === 'no-medication-confirmed'
                          ? 'bg-success'
                          : event.kind.includes('revised') || event.kind.includes('withdrawn')
                            ? 'bg-warning'
                            : 'bg-info',
                      )}
                    />
                    <div className="flex flex-wrap items-baseline gap-2 text-xs">
                      <time className="font-mono text-[11px] text-muted-foreground tabular-nums" dateTime={event.occurredAt}>
                        {formatCompletedClock(event.occurredAt, locale) ?? '—'}
                      </time>
                      <span className="font-medium text-foreground">{milestoneLabel(event.kind)}</span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

function SummaryFact({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="min-w-0">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      <p className="mt-0.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
        {value.trim().length > 0 ? value : '—'}
      </p>
    </div>
  )
}

function PipelineStepButton({
  badge,
  badgeVariant = 'secondary',
  description,
  done = false,
  onClick,
  stepNumber,
  title,
}: {
  badge: string
  badgeVariant?: 'info' | 'secondary' | 'success'
  description: string
  done?: boolean
  onClick: () => void
  stepNumber: string
  title: string
}): React.JSX.Element {
  return (
    <Button
      className="h-auto w-full items-start justify-start gap-2.5 whitespace-normal rounded-md border bg-muted/25 px-2.5 py-2 text-left hover:border-info/50 hover:bg-card"
      onClick={onClick}
      type="button"
      variant="ghost"
    >
      <span
        aria-hidden="true"
        className={cn(
          'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold',
          done
            ? 'border-success/40 bg-success/15 text-success'
            : 'border-info/40 bg-info/10 text-info',
        )}
      >
        {done ? <CheckCircle2Icon className="size-3.5" /> : stepNumber}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-xs font-semibold text-foreground">{title}</span>
          <Badge className="font-mono text-[10.5px]" variant={badgeVariant}>{badge}</Badge>
        </span>
        <span className="text-[11.5px] font-normal text-muted-foreground">{description}</span>
      </span>
    </Button>
  )
}

export function CompletedCaseEmptyDocumentHint({ locale }: { locale: WorkspaceLocale }): React.JSX.Element {
  const zh = locale === 'zh-CN'
  return (
    <div className="flex items-center gap-2 rounded-md border bg-muted/25 p-4 text-sm text-muted-foreground">
      <FileTextIcon aria-hidden="true" className="size-4" />
      <span>{zh ? '本诊次暂无已签署病历文书。' : 'No signed clinical documents recorded.'}</span>
    </div>
  )
}
