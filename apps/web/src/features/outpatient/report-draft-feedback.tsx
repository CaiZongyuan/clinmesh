import { FileTextIcon } from 'lucide-react'
import { RecordSuggestionRow, type Decision } from './record-suggestion-row.tsx'
import { reportLineChange, type ClinicalNoteReportSummary, type ReportChoice } from '@clinmesh/contracts/clinical-proposal'
import { SourceLink } from './source-window.tsx'

type Source = ClinicalNoteReportSummary['sources'][number]

export function safeReports(summary: ClinicalNoteReportSummary | undefined, value: string, batchValue = value) {
  const choices: ReportChoice[] = []
  if (!summary || summary.status === 'stale') return choices
  for (const source of summary.sources) {
    if (source.decision) continue
    const single = reportLineChange(source, value).value
    if (single === undefined || single.length > 4000) continue
    const next = reportLineChange(source, batchValue).value
    if (next === undefined || next.length > 4000) continue
    choices.push({ reportId: source.reportId, version: source.version, action: 'adopt' })
    batchValue = next
  }
  return choices
}

function reportDetails(source: Source) {
  return <div key={source.reportId}>
    <p>{source.name} · {source.reportId} · v{source.version}</p>
    <blockquote>{source.line}</blockquote>
    {source.previousReports?.map(item => <del key={item.reportId}>{item.line}</del>)}
  </div>
}

export function reportReviewDecision(summary: ClinicalNoteReportSummary, value: string, zh: boolean,
  update: (text: string) => void, defer: () => void): Decision {
  const revised = summary.sources.filter(item => item.previousReports?.length)
  const sources = revised.length ? revised : summary.sources
  return {
    state: 'review', changed: true, icon: FileTextIcon, source: sources.map(reportDetails),
    chip: (zh ? '报告 ' : 'Report ') + (sources.length === 1 ? 'v' + sources[0]!.version : '×' + sources.length),
    proposed: value, original: value, defer: true, dismiss: defer,
    acceptLabel: zh ? '确认保留' : 'Confirm and keep',
    reason: value.trim() ? undefined : (zh ? '请先填写' : 'Enter a value'),
    accept: text => update(text ?? value),
  }
}

export function ReportSuggestion({ source, value, zh, disabled, submit, manualEdit, stale, batchEligible = true }: {
  source: Source; value: string; zh: boolean; disabled: boolean; submit(choice: ReportChoice): void
  manualEdit?(): void; stale?: boolean; batchEligible?: boolean
}) {
  const { version, reportId, line } = source
  const change = reportLineChange(source, value)
  const original = value.split('\n').filter(line => source.previousReports?.some(item => item.line === line.trim())).join('\n')
  const chip = (zh ? '报告 v' : 'Report v') + version
  if (!stale && (source.decision || change.kind === 'present')) return <SourceLink zh={zh}
    title={zh ? '报告出处' : 'Report source'} label={<><FileTextIcon />{chip}</>}>{reportDetails(source)}</SourceLink>
  const manual = change.kind === 'manual'
  const validate = (text: string) => (reportLineChange(source, value, text).value?.length ?? 0) > 4000
    ? (zh ? '合并后超出 4000 字' : 'Over 4000 characters') : undefined
  const reason = stale ? (zh ? '请先阅读新版报告' : 'Read latest report')
    : manual ? (zh ? '旧行含批注，请在原文修改' : 'Edit annotated line in place') : validate(line)
      ?? (batchEligible ? undefined : zh ? '请先处理其他辅助检查建议' : 'Resolve other investigation suggestions first')
  return <RecordSuggestionRow zh={zh} disabled={disabled} decision={{
    state: reason ? 'review' : 'suggestion', icon: FileTextIcon, source: reportDetails(source),
    dismissReason: stale ? reason : undefined,
    changed: stale || !!source.previousReports?.length, chip, original, proposed: line, reason, validate,
    editLabel: zh ? '修改报告建议' : 'Edit report suggestion',
    ...(manualEdit && (manual || stale) && { edit: manualEdit }),
    accept: text => submit({ reportId, version, ...(text === undefined ? { action: 'adopt' } : { action: 'edit', text }) }),
    dismiss: () => submit({ reportId, version, action: 'ignore' }),
  }} />
}
