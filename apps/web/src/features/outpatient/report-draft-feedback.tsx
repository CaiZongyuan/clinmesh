import type { ClinicalNoteReportSummary } from '@clinmesh/contracts/clinical-proposal'
import { Button } from '@clinmesh/ui/components/button'
import { ArrowRightIcon, CircleAlertIcon, FileCheck2Icon, SparklesIcon } from 'lucide-react'
import { SourceLink } from './source-window.tsx'

type Props = { summary: ClinicalNoteReportSummary; zh: boolean }

export function ReportDraftFeedback({ summary, onReview, zh }: Props & { onReview(): void }) {
  const { status, sources } = summary
  const reviewCount = summary.reviewFields?.length ?? 0
  const stale = status === 'stale'
  const Icon = stale ? CircleAlertIcon : FileCheck2Icon
  return <div className={`cm-report-receipt flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm ${status === 'applied' && !reviewCount
    ? 'border-success/30 bg-success/5 text-success' : 'border-warning/30 bg-warning/5 text-warning'}`}>
    <Icon className="size-5" aria-hidden="true" />
    <div role="status" aria-atomic="true" className="min-w-36 flex-1">
      <strong className="font-semibold">{stale ? (zh ? '报告已修订，请重新复核' : 'Report revised. Review required.')
        : (zh ? `已整理 ${sources.length} 份报告` : `${sources.length} reports summarized`)}</strong>
      <span className="text-foreground"> · {stale ? (zh ? '旧版摘要暂停使用' : 'Old summary unavailable')
        : reviewCount > 0 ? (zh ? `报告修订，${reviewCount} 个字段待复核` : `Review ${reviewCount} entries`)
          : status === 'applied' ? (zh ? '已写入辅助检查草稿' : 'Added to the investigation draft')
          : (zh ? '辅助检查保留手改，待核对' : 'Your investigation notes are preserved')}</span>
    </div>
    {!stale && <Button size="sm" variant="outline" onClick={onReview}>
      {zh ? '核对病历' : 'Review record'} <ArrowRightIcon aria-hidden="true" />
    </Button>}
  </div>
}

export function ReportFieldReview({ summary, value, onChange, zh }: Props & { value: string; onChange(value: string): void }) {
  if (summary.status === 'stale') return <p role="alert" className="text-sm text-warning">
    {zh ? '引用的报告已变化。请重新阅读并确认最新版本。' : 'Review and acknowledge the revised report.'}
  </p>
  const obsolete = summary.obsoleteLines?.filter(line => value.includes(line)) ?? []
  const retained = value.split('\n').filter(line => !obsolete.includes(line.trim()))
  const lines = new Set(retained.map(line => line.trim()))
  const additions = summary.sources.filter(source => !lines.has(source.line.trim()))
  const manual = retained.some(line => obsolete.some(old => line.includes(old)))
  const next = [retained.join('\n'), ...additions.map(item => item.line)].filter(Boolean).join('\n')
  return <section className="space-y-2 rounded-lg border border-success/20 bg-success/5 px-3 py-2 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      <FileCheck2Icon aria-hidden="true" className="size-4 text-success" />
      <span className="font-medium text-success">{!additions.length && !obsolete.length
        ? (zh ? '已整理到草稿' : 'Added to draft') : (zh ? '保留当前记录 · 待核对' : 'Edits preserved · Review')}</span>
      <span className="text-xs text-muted-foreground">{summary.sources.map(s => `${s.name} v${s.version}`).join(' · ')}</span>
      <SourceLink zh={zh} title={zh ? '报告出处' : 'Report sources'} label={zh ? '查看报告出处' : 'View sources'}>
        {summary.sources.map(s => <section key={s.reportId}>
          <h3 className="font-semibold">{s.name} · {zh ? `第 ${s.version} 版` : `v${s.version}`}</h3>
          <p>{s.line}</p>
        </section>)}
      </SourceLink>
    </div>
    {obsolete.length > 0 && <p role="alert" className="text-warning">
      {manual ? (zh ? '旧版结果含手写批注，请在正文核对并更新。' : 'Review edited lines in the note.')
        : (zh ? '报告已修订，更新时将保留其他记录。' : 'The report was revised. Other notes will be preserved.')}
    </p>}
    {(additions.length > 0 || obsolete.length > 0) && <>
      {additions.map(s => <p key={s.reportId}>{s.line}</p>)}
      <div className="flex flex-wrap gap-2">
        {!manual && <Button agentResponsibility size="xs" variant="outline" disabled={next.length > 4000} onClick={() => onChange(next)}>
          {obsolete.length ? (zh ? '仅更新修订的报告' : 'Update revised reports') : (zh ? '追加到辅助检查' : 'Append findings')}
        </Button>}
      </div>
    </>}
  </section>
}

export function ReportJudgment({ zh, value, text, label, accept, evidence }: {
  zh: boolean; value: string; text: string; label: string; accept(next: string): void; evidence: React.ReactNode
}) {
  if (!text || value.split('\n').some(line => line.trim() === text)) return null
  const next = [value, text].filter(Boolean).join('\n')
  return <div className="flex flex-wrap items-start gap-2 rounded-lg border border-info/20 bg-info/5 px-3 py-2 text-sm">
    <SparklesIcon className="mt-0.5 size-4 text-info" aria-hidden="true" />
    <div className="min-w-36 flex-1">
      <div className="mb-1 text-xs font-semibold text-info">{zh ? `${label}建议 · 待医生核对` : `Suggested ${label} · Review`}</div>
      <p>{text}</p>
      <div className="mt-1 flex flex-wrap gap-1">{evidence}</div>
    </div>
    <Button agentResponsibility size="xs" variant="outline" disabled={next.length > 4000}
      onClick={() => accept(next)}>{zh ? `追加到${label}` : `Append to ${label}`}</Button>
  </div>
}
