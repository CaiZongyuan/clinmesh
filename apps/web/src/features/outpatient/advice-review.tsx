import { useState } from 'react'
import type { OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import { Button } from '@clinmesh/ui/components/button'
import { SourceWindow } from './source-window.tsx'
import { askAdvice } from '../assistant/index.ts'

function EvidenceLine({ fact }: { fact: OutpatientAdviceRevision['evidence'][number] }) {
  const source = fact.sourceLabel ?? (fact.external ? '外院已采信资料' : '本院资料')
  return <li className="space-y-0.5 text-xs">
    <p className="text-foreground">
      <span className="font-medium text-muted-foreground">{source}</span> · {fact.label} · {fact.value}
      {fact.method ? `（${fact.method}）` : ''}
      <span className="ml-1 text-muted-foreground">v{fact.version}</span>
    </p>
    {fact.comparisonSummary && <p className={fact.comparability === 'incomparable' ? 'text-warning' : 'text-info'}>
      {fact.comparisonSummary}
    </p>}
  </li>
}

function LocalGuidelineList({ entry }: { entry: OutpatientAdviceRevision }) {
  const refs = entry.guidance.guidelineRefs ?? []
  if (refs.length === 0) {
    return <p className="text-xs text-muted-foreground">本地指南条款 · {entry.guidance.clause}</p>
  }
  return <div className="space-y-1.5">
    <h4 className="text-xs font-medium text-muted-foreground">本地指南溯源</h4>
    <ul className="space-y-1.5">
      {refs.map(ref => <li key={`${ref.sourceId}:${ref.clause}`} className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-xs">
        <p className="font-medium text-foreground">
          {ref.title}（{ref.version}）· {ref.section} · {ref.clause}
        </p>
        {ref.quote && <p className="mt-0.5 text-muted-foreground">{ref.quote}</p>}
      </li>)}
    </ul>
  </div>
}

export function AdviceReview({ revisions, caseId }: { revisions: OutpatientAdviceRevision[]; caseId: string }) {
  const [selected, select] = useState<number>()
  const [failed, setFailed] = useState(false)
  const current = revisions[0]
  if (!current) return null
  const item = revisions.find(entry => entry.revision === selected)
  const isDegraded = current.guidance.generationMode === 'degraded'

  function askCurrent() {
    if (!current || !askAdvice(caseId, current, false)) return setFailed(true)
    setFailed(false)
    select(undefined)
  }

  return <section className="space-y-2.5 rounded-xl border border-border bg-card p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">循证建议 · 第 {current.revision} 版</span>
        {isDegraded && <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning">降级模式</span>}
      </div>
      <Button size="xs" variant="outline" onClick={() => select(current.revision)}>诊疗回顾</Button>
    </div>

    {isDegraded && current.guidance.degradedReason && (
      <p role="status" className="rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-1.5 text-xs text-warning">
        {current.guidance.degradedReason}
      </p>
    )}

    <h3 className="font-semibold text-foreground">{current.guidance.title}</h3>
    <p className="text-sm leading-relaxed text-foreground">{current.guidance.explanation}</p>
    <p className="text-xs text-warning">{current.guidance.limitation}</p>

    {current.guidance.changeReason && (
      <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
        {current.guidance.previousVersion
          ? `较第 ${current.guidance.previousVersion} 版变化原因：${current.guidance.changeReason}`
          : `版本说明：${current.guidance.changeReason}`}
      </p>
    )}

    {current.evidence.length > 0 && (
      <div className="space-y-1">
        <h4 className="text-xs font-medium text-muted-foreground">当前支持证据（{current.evidence.length} 项）</h4>
        <ul className="space-y-1">
          {current.evidence.map(fact => <EvidenceLine key={`${fact.factId}@${fact.version}`} fact={fact} />)}
        </ul>
      </div>
    )}

    <LocalGuidelineList entry={current} />

    <div className="flex flex-wrap gap-1.5 pt-1">
      <Button variant="outline" size="xs" onClick={askCurrent}>为什么这样建议？</Button>
      <Button variant="ghost" size="xs" onClick={() => select(current.revision)}>查证完整快照</Button>
    </div>
    {failed && <p role="status" className="text-xs text-warning">当前助手会话不可用，请核对患者及连接。</p>}

    <div className="space-y-1.5 border-t border-border/70 pt-2">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-medium text-muted-foreground">版本演化（共 {revisions.length} 版）</h4>
      </div>
      <ol className="space-y-1.5">
        {revisions.map(entry => <li key={entry.revision} className="rounded-lg border border-border/60 bg-background/60 p-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-medium text-foreground">
              第 {entry.revision} 版{entry.revision === current.revision ? ' · 当前' : ''}
            </span>
            <Button size="xs" variant="ghost" onClick={() => select(entry.revision)}>
              查看第 {entry.revision} 版依据
            </Button>
          </div>
          <p className="mt-0.5 text-foreground">{entry.guidance.title}</p>
          {entry.guidance.changeReason && (
            <p className="mt-0.5 text-muted-foreground">
              {entry.guidance.previousVersion ? `较第 ${entry.guidance.previousVersion} 版：` : ''}{entry.guidance.changeReason}
            </p>
          )}
          <p className="mt-0.5 text-muted-foreground">
            已纳入核实证据 {entry.evidence.length} 项
          </p>
        </li>)}
      </ol>
    </div>

    {item && <SourceWindow title="诊疗回顾" close={() => select(undefined)} wide>
      <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-1" aria-label="建议版本">
          {revisions.map(entry => <Button key={entry.revision} variant={entry === item ? 'secondary' : 'ghost'}
            aria-pressed={entry === item} onClick={() => select(entry.revision)}>
            {entry === current ? `第 ${entry.revision} 版 · 当前` : `第 ${entry.revision} 版`}
          </Button>)}
        </div>
        <div className="space-y-3" key={item.revision}>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{item.recordedAt}</span>
            <span>·</span>
            <span>{item.packId} {item.packVersion}</span>
            {item.guidance.generationMode === 'degraded' && (
              <span className="rounded-md bg-warning/15 px-1.5 py-0.5 font-medium text-warning">降级模式</span>
            )}
          </div>
          <h3 className="font-semibold">{item.guidance.title}</h3>
          <p>{item.guidance.explanation}</p>
          <p className="text-warning">{item.guidance.limitation}</p>
          {item.guidance.changeReason && (
            <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
              {item.guidance.previousVersion
                ? `较第 ${item.guidance.previousVersion} 版变化原因：${item.guidance.changeReason}`
                : `版本说明：${item.guidance.changeReason}`}
            </p>
          )}
          <div className="space-y-1.5">
            <h4 className="font-medium">当时的依据</h4>
            {(item.complaint.facts?.length ? item.complaint.facts : [item.complaint]).map((fact, index) =>
              <p key={index} className="text-xs">诊前第 {fact.turn} 轮 · v{fact.version}　{fact.quote}</p>)}
            {item.interview?.map(turn => <p key={turn.turnId} className="text-xs">
              {turn.speaker === 'patient' ? '患者' : '医生'}　{turn.text}
            </p>)}
            {item.evidence.length > 0 ? (
              <ul className="space-y-1">
                {item.evidence.map(fact => <EvidenceLine key={`${fact.factId}@${fact.version}`} fact={fact} />)}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">当时尚无已采信的外院报告或本院已回报客观结果。</p>
            )}
          </div>
          <LocalGuidelineList entry={item} />
          {item.revision === current.revision && (
            <div className="pt-1">
              <Button size="sm" variant="outline" onClick={askCurrent}>为什么这样建议？</Button>
            </div>
          )}
          {failed && <p role="status" className="text-xs text-warning">未发送，请先核对当前助手会话。</p>}
        </div>
      </div>
    </SourceWindow>}
  </section>
}
