import { clinicalConclusion } from './report-conclusion.ts'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalFactLedgerQueryOptions } from '../cds/index.ts'
import { outpatientReportStatus, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { reportRecords, reportStatusLabel, type ReportRecord } from '../../shell/outpatient-report-records.ts'

type SummaryProps = {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onOpen: (kind: ReportRecord['kind'], requestId: string, reportId: string) => void
}

export function VisitReportSummary(props: SummaryProps & { scope?: string; revision?: string }) {
  const hasMeasurements = props.detail.laboratoryRequests?.requests.some(request => request.report?.results.some(result => 'unit' in result))
  return hasMeasurements && props.scope && props.revision
    ? <SummaryWithHistory {...props} scope={props.scope} revision={props.revision} />
    : <Summary {...props} facts={[]} />
}

function SummaryWithHistory({ scope, revision, ...props }: SummaryProps & { scope: string; revision: string }) {
  const { caseId, patient } = props.detail
  const options = clinicalFactLedgerQueryOptions(scope, { kind: 'outpatient', caseId })
  const query = useQuery({ ...options, queryKey: [...options.queryKey, revision] })
  const facts = query.isSuccess && !query.isFetching && !query.isPlaceholderData && query.data.subjectKind === 'outpatient'
    && query.data.subjectId === caseId && query.data.patientId === patient.id ? query.data.facts : []
  return <Summary {...props} facts={facts} />
}

function Summary({ detail, locale, onOpen, facts }: SummaryProps & { facts: ClinicalFact[] }) {
  const zh = locale === 'zh-CN'
  const reports = reportRecords(detail, locale).flatMap(({ kind, request, title }) =>
    request.report ? [{ kind, id: request.id, title, report: request.report }] : [])
  if (!reports.length) return null
  const heading = zh ? '复诊摘要' : 'Results this visit'
  return <section className="space-y-1 rounded-lg border border-info/25 bg-info/5 px-3 py-2 text-sm" aria-label={heading}>
    <h3 className="font-semibold text-info">{heading}</h3>
    {reports.map(({ kind, id, title, report }) => (
      <div key={id}>
        <Button variant="link" className="h-auto max-w-full justify-start p-0 text-left whitespace-normal" onClick={() => onOpen(kind, id, report.diagnosticReportId)}>
          {title} · {zh ? '本院 · 签发' : 'Local · Issued'} · {formatClinicalDateTime(report.issuedAt, locale)} · v{report.revisionNumber} · {reportStatusLabel(outpatientReportStatus(report, detail.sameVisitReportViews), locale)}
        </Button>
        {'specimenId' in report && 'results' in report && report.results.map(result => 'unit' in result && (
          <div key={result.observationId} className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
            <Button variant="link" className="h-auto max-w-full p-0 whitespace-normal" onClick={() => onOpen(kind, id, report.diagnosticReportId)}>
              {result.display} · {result.value} {result.unit.display}
            </Button>
            <MeasurementHistory facts={facts} locale={locale} observationId={result.observationId} value={result.value} unit={result.unit.code} />
          </div>
        ))}
        <p className="line-clamp-2">{'conclusion' in report ? clinicalConclusion(report.conclusion) : 'diagnosis' in report ? report.diagnosis : null}</p>
      </div>
    ))}
  </section>
}

function quantity(fact: ClinicalFact) {
  const value = fact.value.normalizedValue
  return value && typeof value === 'object' && 'unit' in value ? value : null
}

function MeasurementHistory({ facts, locale, observationId, unit, value }: {
  facts: ClinicalFact[]
  locale: WorkspaceLocale
  observationId: string
  unit: string
  value: number
}) {
  const zh = locale === 'zh-CN'
  const measurements = facts.filter(fact => fact.category === 'laboratory' && fact.recordStatus !== 'entered-in-error'
    && !fact.relation.supersededByFactId && fact.presence === 'present'
    && (fact.provenance.recordType === 'Observation'
      || (fact.provenance.recordType === 'ClinicalReportedFact' && fact.institutionScope === 'external'
        && fact.provenance.sourceSystemId === 'clinmesh-external-manual-entry' && fact.clinicianVerification.verified)))
  const current = measurements.find(fact => fact.provenance.recordId === observationId && fact.institutionScope === 'local')
  if (!current || quantity(current)?.value !== value || quantity(current)?.unit !== unit) return null
  const history = measurements.filter(fact => fact !== current && fact.itemCode.code === current.itemCode.code
    && (!fact.effectiveAt || !current.effectiveAt || Date.parse(fact.effectiveAt) <= Date.parse(current.effectiveAt)))
  const byTime = new Map<number, ClinicalFact[]>()
  const separate = []
  for (const fact of history) {
    const reason = difference(current, fact, unit, zh)
    if (reason) separate.push(<FactRow key={fact.factId} fact={fact} reason={reason} locale={locale} />)
    else {
      const time = Date.parse(fact.effectiveAt!)
      byTime.set(time, [...byTime.get(time) ?? [], fact])
    }
  }
  const comparable: ClinicalFact[] = []
  for (const [, group] of [...byTime].sort(([a], [b]) => a - b)) {
    if (group.length === 1) comparable.push(group[0]!)
    else for (const fact of group) separate.push(<FactRow key={fact.factId} fact={fact} reason={zh ? '时间重叠' : 'Same time'} locale={locale} />)
  }
  const prior = comparable.at(-1)
  const delta = prior ? Number((value - quantity(prior)!.value).toPrecision(12)) : null
  return <>
    {delta !== null && Number.isFinite(delta) && <span>{zh ? '较上次' : 'Change'} {delta > 0 ? '+' : ''}{delta} {unit}</span>}
    {comparable.length > 1
      ? <Trend points={[...comparable, current]} locale={locale} />
      : prior && <FactRow fact={prior} reason={null} locale={locale} />}
    {separate}
  </>
}

function Trend({ points, locale }: { points: ClinicalFact[]; locale: WorkspaceLocale }) {
  const [expanded, setExpanded] = useState(false)
  const zh = locale === 'zh-CN'
  return <>
    <Button variant="link" className="h-auto p-0" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? (zh ? '收起趋势' : 'Hide trend') : (zh ? '查看趋势' : 'Show trend')} ({points.length})
    </Button>
    {expanded && <ol className="w-full space-y-1">
      {points.map(point => <li key={point.factId}><FactRow fact={point} reason={null} locale={locale} /></li>)}
    </ol>}
  </>
}

function difference(current: ClinicalFact, fact: ClinicalFact, unit: string, zh: boolean) {
  if (fact.itemCode.system !== current.itemCode.system) return zh ? '项目编码体系不同' : 'Different coding system'
  if (fact.institutionScope !== current.institutionScope || fact.provenance.sourceSystemId !== current.provenance.sourceSystemId)
    return zh ? '来源不同' : 'Different source'
  if (quantity(fact)?.unit !== unit) return zh ? '单位不同' : 'Different unit'
  if (!fact.method?.trim() || !current.method?.trim()) return zh ? '方法不明' : 'Unknown method'
  if (fact.method !== current.method) return zh ? '方法不同' : 'Different method'
  if (!current.effectiveAt || !fact.effectiveAt) return zh ? '时间不明' : 'Unknown time'
  if (Date.parse(current.effectiveAt) === Date.parse(fact.effectiveAt)) return zh ? '时间重叠' : 'Same time'
  if ([fact, current].some(item => !item.eligibleForScoringAndRedLine || item.qualityFlags.length || item.requiresRecheckPrompt
    || item.verificationStatus === 'provisional' || item.conflictingFactIds.length || item.isExpiredAtAsOf))
    return zh ? '需复核' : 'Review required'
  return null
}

function FactRow({ fact, reason, locale }: { fact: ClinicalFact; reason: string | null; locale: WorkspaceLocale }) {
  const zh = locale === 'zh-CN'
  const outsideReport = fact.provenance.recordType === 'ClinicalReportedFact'
  const source = fact.institutionScope === 'local' ? (zh ? '本院检验' : 'Local lab')
    : outsideReport ? (zh ? '外院报告' : 'External report') : (zh ? '外院检验' : 'External lab')
  const status = fact.clinicianVerification.verified ? (zh ? '已采信' : 'Accepted')
    : fact.verificationStatus === 'provisional' ? (zh ? '待医生核对' : 'Unverified') : null
  return <div className="flex w-full flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
    {!outsideReport && fact.effectiveAt && <time dateTime={fact.effectiveAt}>{locale === 'zh-CN' ? '采集 ' : 'Collected '}{formatClinicalDateTime(fact.effectiveAt, locale)}</time>}
    <span className="font-medium text-foreground">{fact.value.rawText}</span>
    <span>{source}{status && ` · ${status}`} · v{fact.provenance.recordVersion}</span>
    {fact.method && <span>{fact.method}</span>}
    {reason && <span>{reason}</span>}
  </div>
}
