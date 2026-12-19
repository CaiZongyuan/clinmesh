import { reportLineChange, type ClinicalNoteReportSummary, type ReportChoice } from '@clinmesh/contracts/clinical-proposal'
import { Button } from '@clinmesh/ui/components/button'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useState } from 'react'
import { SourceLink } from './source-window.tsx'

type Source = ClinicalNoteReportSummary['sources'][number]

export function safeReports(summary: ClinicalNoteReportSummary | undefined, value: string) {
  const choices: ReportChoice[] = []
  if (!summary || summary.status === 'stale') return choices
  for (const source of summary.sources) {
    if (source.decision) continue
    const next = reportLineChange(source, value).value
    if (next === undefined || next.length > 4000) continue
    choices.push({ reportId: source.reportId, version: source.version, action: 'adopt' })
    value = next
  }
  return choices
}

export function ReportSuggestion({ source, value, zh, disabled, submit }: {
  source: Source; value: string; zh: boolean; disabled: boolean; submit(choice: ReportChoice): void
}) {
  const [edit, setEdit] = useState<string>()
  const { version, reportId, line, name } = source
  const change = reportLineChange(source, value, edit?.trim())
  if (source.decision || change.kind === 'present') return <div className="flex items-center gap-1 text-xs text-muted-foreground">
    <SourceLink zh={zh} title={zh ? '报告出处' : 'Report source'} label={name + ' · v' + version}>
      <p>{reportId} · v{version}</p><p>{line}</p>
    </SourceLink>
    {source.decision === 'ignore' ? (zh ? '已忽略' : 'Ignored')
      : source.decision === 'edit' ? (zh ? '已修改' : 'Edited') : (zh ? '已整理到草稿' : 'Added to draft')}
  </div>
  const manual = change.kind === 'manual'
  const long = change.value !== undefined && change.value.length > 4000
  return <div className="flex flex-wrap items-center gap-1 rounded-sm bg-muted/50 px-2 py-1 text-sm text-muted-foreground">
    <SourceLink zh={zh} title={zh ? '报告出处' : 'Report source'} label={name + ' · v' + version}>
      <p>{reportId} · v{version}</p><p>{line}</p>
    </SourceLink>
    <span className="min-w-0 flex-1 basis-40 wrap-anywhere">
      {manual ? (zh ? '旧行含批注，请手动核对' : 'Review annotated line manually')
        : change.kind === 'replace' ? (zh ? '替换旧版' : 'Replace prior version') : (zh ? '新增 1 行' : 'Add one line')}
      {' · '}{line}
    </span>
    {edit !== undefined && <Textarea aria-label={zh ? '修改报告建议' : 'Edit report suggestion'} className="basis-full" disabled={disabled}
      value={edit} onChange={event => setEdit(event.currentTarget.value)} />}
    {long && <span className="text-warning">{zh ? '超出 4000 字' : 'Over 4000 characters'}</span>}
    {!manual && <>
      <Button agentResponsibility variant="ghost" size="xs" disabled={disabled || long || (edit !== undefined && !edit.trim())}
        onClick={() => submit({ reportId, version, ...(edit === undefined ? { action: 'adopt' } : { action: 'edit', text: edit }) })}>{zh ? '采纳' : 'Adopt'}</Button>
      <Button variant="ghost" size="xs" disabled={disabled} onClick={() => setEdit(edit === undefined ? line : undefined)}>
        {edit === undefined ? (zh ? '修改' : 'Edit') : (zh ? '取消' : 'Cancel')}</Button>
    </>}
    <Button agentResponsibility variant="ghost" size="xs" disabled={disabled}
      onClick={() => submit({ reportId, version, action: 'ignore' })}>{zh ? '忽略' : 'Ignore'}</Button>
  </div>
}

export function ReportReceipt({ summary, zh }: { summary: ClinicalNoteReportSummary; zh: boolean }) {
  const { sources, status } = summary
  const review = summary.reviewFields?.length ?? 0
  if (status === 'stale') return <span role="alert" className="text-xs text-warning">
    {zh ? '报告已修订，旧版摘要暂停使用，请重新阅读' : 'Report revised. Read the latest version.'}
  </span>
  return <span role="status" className="text-xs text-muted-foreground">
    {zh ? `已整理 ${sources.length} 份报告` : `${sources.length} reports summarized`}
    {review > 0 && <span className="text-warning">{zh ? ` · 报告修订，${review} 个字段待复核` : ` · Review ${review} fields`}</span>}
  </span>
}
