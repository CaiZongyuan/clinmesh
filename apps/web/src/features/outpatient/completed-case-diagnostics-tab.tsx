import type { ClinicalCatalog, DoctorCompletedCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Label } from '@clinmesh/ui/components/label'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon } from 'lucide-react'
import { useState } from 'react'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { ExaminationReportText, investigationStatusLabels } from '../diagnostics/index.ts'
import { ImagingRequestList, useImagingViewState } from './imaging-page.tsx'
import { PathologyRequestList } from './pathology-page.tsx'
import {
  diffIsoMinutes,
  EXAMINATION_ABNORMAL_PATTERN,
  formatCompletedLabRawValue,
  hasPositiveImpressionFinding,
  IMAGING_ABNORMAL_PATTERN,
  isNonNormalInterpretation,
  resolveCompletedLaboratoryName,
  type CompletedLaboratoryReport,
  type CompletedLaboratoryRequest,
} from './completed-case-governance-model.ts'
import {
  ClosedLoopStepper,
  formatCompletedClock,
  LabRangeBar,
  type ClosedLoopStep,
} from './completed-case-visual-primitives.tsx'

type DiagnosticModalityFilter = 'all' | 'lab' | 'exam' | 'imaging' | 'pathology'

export function CompletedCaseDiagnosticsTab({
  canCorrectReports,
  catalog,
  detail,
  locale,
  onImagingChanged,
  session,
}: {
  canCorrectReports: boolean
  catalog: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  locale: WorkspaceLocale
  onImagingChanged: () => Promise<unknown>
  session: SessionContext
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const imagingView = useImagingViewState(detail.caseId)
  const [modality, setModality] = useState<DiagnosticModalityFilter>('all')
  const [abnormalOnly, setAbnormalOnly] = useState(false)

  const counts = {
    all: detail.laboratoryRequests.length
      + detail.examinationRequests.length
      + detail.imagingRequests.length
      + detail.pathologyRequests.length,
    exam: detail.examinationRequests.length,
    imaging: detail.imagingRequests.length,
    lab: detail.laboratoryRequests.length,
    pathology: detail.pathologyRequests.length,
  }

  const visibleLabs = (modality === 'all' || modality === 'lab')
    ? detail.laboratoryRequests.filter(request => {
        if (!abnormalOnly) return true
        if (request.report === undefined) return false
        return request.report.results.some(r => r.critical === true || isNonNormalInterpretation(r.interpretation))
      })
    : []

  const visibleExams = (modality === 'all' || modality === 'exam')
    ? detail.examinationRequests.filter(request => {
        if (!abnormalOnly) return true
        if (request.report === undefined) return false
        return request.report.results.some(r => isNonNormalInterpretation(r.interpretation))
          || hasPositiveImpressionFinding(request.report.impression, EXAMINATION_ABNORMAL_PATTERN)
      })
    : []

  const visibleImaging = (modality === 'all' || modality === 'imaging')
    ? detail.imagingRequests.filter(request => {
        if (!abnormalOnly) return true
        return request.report !== undefined
          && hasPositiveImpressionFinding(request.report.impression, IMAGING_ABNORMAL_PATTERN)
      })
    : []

  const visiblePathology = (modality === 'all' || modality === 'pathology')
    ? detail.pathologyRequests.filter(request => !abnormalOnly || request.report !== undefined)
    : []

  const hasAnyVisible = visibleLabs.length > 0
    || visibleExams.length > 0
    || visibleImaging.length > 0
    || visiblePathology.length > 0

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Modality Filter & Abnormal-Only Toolbar */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2">
        <div className="max-w-full min-w-0 overflow-x-auto">
          <SegmentedControl<DiagnosticModalityFilter>
            aria-label={zh ? '医技检查模态筛选' : 'Investigation modality filter'}
            onValueChange={value => {
              if (value === 'all' || value === 'lab' || value === 'exam' || value === 'imaging' || value === 'pathology') {
                setModality(value)
              }
            }}
            value={modality}
          >
            <SegmentedControlItem value="all">{zh ? `全部 (${counts.all})` : `All (${counts.all})`}</SegmentedControlItem>
            <SegmentedControlItem value="lab">{zh ? `检验 (${counts.lab})` : `Lab (${counts.lab})`}</SegmentedControlItem>
            <SegmentedControlItem value="exam">{zh ? `功能 (${counts.exam})` : `Exam (${counts.exam})`}</SegmentedControlItem>
            <SegmentedControlItem value="imaging">{zh ? `放射 (${counts.imaging})` : `Imaging (${counts.imaging})`}</SegmentedControlItem>
            <SegmentedControlItem value="pathology">{zh ? `病理 (${counts.pathology})` : `Pathology (${counts.pathology})`}</SegmentedControlItem>
          </SegmentedControl>
        </div>

        <Label className="inline-flex cursor-pointer items-center gap-2 text-xs font-normal text-foreground" htmlFor="completed-diag-abnormal-only">
          <Checkbox
            checked={abnormalOnly}
            id="completed-diag-abnormal-only"
            onCheckedChange={setAbnormalOnly}
          />
          <span>{zh ? '仅显示异常 / 危急指标' : 'Abnormal / critical only'}</span>
        </Label>
      </div>

      {!hasAnyVisible ? (
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
          {counts.all === 0
            ? messages.noLaboratoryRequests
            : (zh ? '当前筛选条件下无匹配的检验检查记录。' : 'No investigations match the current filter.')}
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          {/* 1. Laboratory Requests */}
          {visibleLabs.map(request => (
            <CompletedLaboratoryCard
              abnormalOnly={abnormalOnly}
              catalog={catalog}
              key={request.id}
              locale={locale}
              request={request}
            />
          ))}

          {/* 2. Functional Examinations */}
          {visibleExams.map(request => {
            const tat = diffIsoMinutes(request.authoredAt, request.report?.issuedAt)
            const steps: ClosedLoopStep[] = request.status === 'cancelled'
              ? [
                  { label: zh ? '① 开立' : '1. Ordered', state: 'done', time: formatCompletedClock(request.authoredAt, locale) },
                  { label: zh ? '② 已取消' : '2. Cancelled', state: 'muted' },
                ]
              : [
                  { label: zh ? '① 开立' : '1. Ordered', state: 'done', time: formatCompletedClock(request.authoredAt, locale) },
                  {
                    label: zh
                      ? `② 报告发布${request.report !== undefined ? ` v${request.report.revisionNumber}` : ''}`
                      : `2. Reported${request.report !== undefined ? ` v${request.report.revisionNumber}` : ''}`,
                    state: request.report === undefined ? 'muted' : request.report.revisionNumber > 1 ? 'warn' : 'done',
                    time: formatCompletedClock(request.report?.issuedAt, locale),
                  },
                  {
                    label: zh ? '③ 医生已阅' : '3. Acknowledged',
                    state: request.report?.acknowledgement !== undefined ? 'done' : 'muted',
                    time: formatCompletedClock(request.report?.acknowledgement?.acknowledgedAt, locale),
                  },
                ]
            return (
              <Card className="gap-0 py-0 shadow-none" key={request.id}>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="info">{zh ? '功能检查' : 'Functional exam'}</Badge>
                    <CardTitle className="text-sm font-semibold">{request.service.name}</CardTitle>
                    <Badge className="font-mono text-xs" variant="outline">ServiceRequest/{request.serviceRequestId}</Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {tat === undefined ? null : <Badge className="font-mono text-xs" variant="secondary">TAT {tat} min</Badge>}
                    <Badge variant={request.status === 'acknowledged' ? 'success' : 'outline'}>
                      {investigationStatusLabels[request.status][zh ? 0 : 1]}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-2.5 p-3.5">
                  <ClosedLoopStepper steps={steps} />
                  <p className="text-xs text-muted-foreground">{request.indication}</p>
                  {request.report === undefined ? null : (
                    <ExaminationReportText locale={locale} outpatient report={request.report} />
                  )}
                  {request.previousReports.length === 0 ? null : (
                    <details className="group rounded-md border border-warning/40 bg-warning/10">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-warning [&::-webkit-details-marker]:hidden">
                        <span>
                          {zh
                            ? `历史报告 · ${request.previousReports.length}`
                            : `Earlier reports · ${request.previousReports.length}`}
                        </span>
                        <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open:rotate-180" />
                      </summary>
                      <div className="flex flex-col gap-3 border-t border-warning/30 bg-card p-3">
                        {request.previousReports.map(previous => (
                          <ExaminationReportText
                            key={previous.diagnosticReportId}
                            locale={locale}
                            outpatient
                            report={previous}
                          />
                        ))}
                      </div>
                    </details>
                  )}
                </CardContent>
              </Card>
            )
          })}

          {/* 3. Radiology / Imaging Requests */}
          {visibleImaging.length === 0 ? null : (
            <Card className="gap-0 py-0 shadow-none">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b px-3.5 py-2.5">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                  <Badge variant="info">{zh ? '放射检查' : 'Radiology'}</Badge>
                  <span>{zh ? `共 ${visibleImaging.length} 项申请` : `${visibleImaging.length} request(s)`}</span>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-3.5">
                <ImagingRequestList
                  actions={{ canCorrect: canCorrectReports, onChanged: onImagingChanged, session, view: imagingView }}
                  locale={locale}
                  readOnly
                  requests={visibleImaging}
                />
              </CardContent>
            </Card>
          )}

          {/* 4. Pathology Consultation Requests */}
          {visiblePathology.length === 0 ? null : (
            <Card className="gap-0 py-0 shadow-none">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b px-3.5 py-2.5">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                  <Badge variant="info">{zh ? '病理会诊' : 'Pathology'}</Badge>
                  <span>{zh ? `共 ${visiblePathology.length} 项会诊` : `${visiblePathology.length} consultation(s)`}</span>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-3.5">
                <PathologyRequestList
                  actions={{ canCorrect: canCorrectReports, onChanged: onImagingChanged, session, view: imagingView }}
                  locale={locale}
                  readOnly
                  requests={visiblePathology}
                />
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  )
}

function CompletedLaboratoryCard({
  abnormalOnly,
  catalog,
  locale,
  request,
}: {
  abnormalOnly: boolean
  catalog: ClinicalCatalog | undefined
  locale: WorkspaceLocale
  request: CompletedLaboratoryRequest
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const title = resolveCompletedLaboratoryName(request, catalog, locale)
  const tat = diffIsoMinutes(request.authoredAt, request.report?.issuedAt)
  const standardLabel = request.laboratoryService?.standardStatus?.standard

  const steps: ClosedLoopStep[] = request.status === 'cancelled'
    ? [
        { label: zh ? '① 开立' : '1. Ordered', state: 'done', time: formatCompletedClock(request.authoredAt, locale) },
        { label: zh ? '② 受控取消' : '2. Cancelled', state: 'muted' },
      ]
    : [
        { label: zh ? '① 开立' : '1. Ordered', state: 'done', time: formatCompletedClock(request.authoredAt, locale) },
        {
          label: zh
            ? `② 报告发布${request.report !== undefined ? ` v${request.report.revisionNumber}` : ''}`
            : `2. Report${request.report !== undefined ? ` v${request.report.revisionNumber}` : ''}`,
          state: request.report === undefined ? 'muted' : request.report.revisionNumber > 1 ? 'warn' : 'done',
          time: formatCompletedClock(request.report?.issuedAt, locale),
        },
        {
          label: zh ? '③ 医生已阅' : '3. Acknowledged',
          state: request.report?.acknowledgement !== undefined ? 'done' : 'muted',
          time: formatCompletedClock(request.report?.acknowledgement?.acknowledgedAt, locale),
        },
      ]

  return (
    <Card className="gap-0 py-0 shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="info">{zh ? '检验' : 'Lab'}</Badge>
          <CardTitle className="text-sm font-semibold">{title}</CardTitle>
          {standardLabel === undefined ? null : (
            <Badge className="font-mono text-xs" variant="outline">{standardLabel}</Badge>
          )}
          <Badge className="font-mono text-xs" variant="secondary">ServiceRequest/{request.serviceRequestId}</Badge>
          {request.report !== undefined && request.report.revisionNumber > 1 ? (
            <Badge variant="warning">{zh ? `已更正 · v${request.report.revisionNumber}` : `Revised v${request.report.revisionNumber}`}</Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {tat === undefined ? null : <Badge className="font-mono text-xs" variant="secondary">TAT {tat} min</Badge>}
          <Badge variant={request.status === 'acknowledged' ? 'success' : request.status === 'cancelled' ? 'secondary' : 'outline'}>
            {investigationStatusLabels[request.status][zh ? 0 : 1]}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-3 p-3.5">
        <ClosedLoopStepper steps={steps} />

        {request.previousReports.length === 0 ? null : (
          <details className="group rounded-md border border-warning/40 bg-warning/10">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-warning [&::-webkit-details-marker]:hidden">
              <span>
                {zh
                  ? `存在 ${request.previousReports.length} 份历史更正前报告${request.report?.revisionReason ? `：${request.report.revisionReason}` : ''}`
                  : `${request.previousReports.length} superseded report version(s)`}
              </span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open:rotate-180" />
            </summary>
            <div className="flex flex-col gap-3 border-t border-warning/30 bg-card p-3">
              {request.previousReports.map(prev => (
                <LaboratoryReportTable
                  abnormalOnly={abnormalOnly}
                  current={false}
                  key={prev.diagnosticReportId}
                  locale={locale}
                  report={prev}
                />
              ))}
            </div>
          </details>
        )}

        {request.report === undefined ? (
          <p className="text-xs text-muted-foreground">
            {request.status === 'cancelled'
              ? (zh ? '该检验申请已取消留痕，未产生报告。' : 'Cancelled prior to reporting.')
              : (zh ? '暂无检验报告数据。' : 'No report available.')}
          </p>
        ) : (
          <LaboratoryReportTable
            abnormalOnly={abnormalOnly}
            current
            locale={locale}
            report={request.report}
          />
        )}
      </CardContent>
    </Card>
  )
}

function LaboratoryReportTable({
  abnormalOnly,
  current,
  locale,
  report,
}: {
  abnormalOnly: boolean
  current: boolean
  locale: WorkspaceLocale
  report: CompletedLaboratoryReport
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const visibleResults = abnormalOnly
    ? report.results.filter(r => r.critical === true || isNonNormalInterpretation(r.interpretation))
    : report.results
  const versionLabel = zh
    ? (current ? '当前报告' : `已更正 · 第 ${report.revisionNumber.toLocaleString(locale)} 次报告`)
    : (current ? messages.laboratoryReportCurrentVersion : messages.laboratoryReportReplacedVersion)
        .replace('{version}', report.revisionNumber.toLocaleString(locale))

  return (
    <section className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={current ? 'secondary' : 'outline'}>{versionLabel}</Badge>
          {report.acknowledgement === undefined ? null : (
            <Badge variant="success">{messages.laboratoryReportAcknowledged}</Badge>
          )}
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          Specimen/{report.specimenId} · DiagnosticReport/{report.diagnosticReportId}
        </span>
      </div>

      {report.revisionReason === undefined ? null : (
        <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{messages.laboratoryReportRevisionReason}: </span>
          {report.revisionReason}
        </p>
      )}

      <p className="whitespace-pre-wrap break-words text-xs text-foreground">
        <span className="font-medium">{messages.laboratoryReportConclusion}: </span>
        {report.conclusion}
      </p>

      <div className="min-w-0 overflow-x-auto rounded-md border">
        <Table className="min-w-[42rem]">
          <TableHeader>
            <TableRow>
              <TableHead>{messages.laboratoryItem}</TableHead>
              <TableHead>{messages.result}</TableHead>
              <TableHead>{zh ? '参考区间微标尺' : 'Range visual'}</TableHead>
              <TableHead>{messages.referenceRange}</TableHead>
              <TableHead>{zh ? '判读' : 'Flag'}</TableHead>
              <TableHead>Observation</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleResults.map(result => {
              const isCritical = result.critical === true
              const isAbnormal = isNonNormalInterpretation(result.interpretation)
              const arrow = result.interpretation === 'high' ? ' ↑' : result.interpretation === 'low' ? ' ↓' : ''
              return (
                <TableRow
                  className={cn(
                    isCritical && 'bg-destructive/10',
                    !isCritical && isAbnormal && 'bg-warning/10',
                  )}
                  key={result.observationId}
                >
                  <TableCell>
                    <div className="font-medium text-foreground">{result.display}</div>
                    <div className="font-mono text-xs text-muted-foreground">{result.code}</div>
                  </TableCell>
                  <TableCell
                    className={cn(
                      'whitespace-nowrap font-mono text-xs font-semibold tabular-nums',
                      isCritical ? 'text-destructive' : isAbnormal ? 'text-warning' : 'text-foreground',
                    )}
                  >
                    {formatCompletedLabRawValue(result.value, locale)}
                    {result.unit === undefined ? null : ` ${result.unit.display}`}
                    {arrow}
                  </TableCell>
                  <TableCell>
                    <LabRangeBar locale={locale} result={result} />
                  </TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-xs">{result.referenceRange?.text ?? '—'}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      {isCritical ? <Badge variant="destructive">{zh ? '危急值' : 'Critical'}</Badge> : null}
                      {result.interpretation === undefined ? null : (
                        <Badge variant={result.interpretation === 'normal' ? 'success' : 'warning'}>
                          {result.interpretation === 'normal'
                            ? messages.normal
                            : result.interpretation === 'high'
                              ? messages.abnormalHigh
                              : result.interpretation === 'low'
                                ? messages.abnormalLow
                                : messages.abnormal}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                    {result.observationId}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
    </section>
  )
}
