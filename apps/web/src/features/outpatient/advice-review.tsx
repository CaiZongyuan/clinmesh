import { useState } from 'react'
import type { OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import { Button } from '@clinmesh/ui/components/button'
import { SourceWindow } from './source-window.tsx'
import { askAdvice } from '../assistant/index.ts'

export function AdviceReview({ revisions, caseId }: { revisions: OutpatientAdviceRevision[]; caseId: string }) {
  const [selected, select] = useState<number>()
  const [failed, setFailed] = useState(false)
  const current = revisions[0]
  if (!current) return null
  const item = revisions.find(entry => entry.revision === selected)
  function ask(entry: OutpatientAdviceRevision) {
    if (!askAdvice(caseId, entry, entry.revision !== current?.revision)) return setFailed(true)
    setFailed(false)
    select(undefined)
  }
  return <section className="space-y-2 rounded-xl border border-border bg-card p-3">
    <div className="flex items-center justify-between">
      <span className="text-xs text-muted-foreground">建议 · 第 {current.revision} 版</span>
      <Button size="xs" variant="outline" onClick={() => select(current.revision)}>诊疗回顾</Button>
    </div>
    <h3 className="font-semibold">{current.guidance.title}</h3>
    {current.evidence.filter(f => f.external).map(f => <p key={f.factId} className="text-xs text-muted-foreground">
      已核实 · {f.label} · {f.value}
    </p>)}
    <p>{current.guidance.explanation}</p>
    <div className="flex flex-wrap gap-1">
      <Button variant="outline" size="xs" onClick={() => ask(current)}>为什么这样建议？</Button>
      <Button variant="ghost" size="xs" onClick={() => select(current.revision)}>查证</Button>
    </div>
    {failed && <p role="status">当前助手会话不可用，请核对患者及连接。</p>}
    {item && <SourceWindow title="诊疗回顾" close={() => select(undefined)} wide>
      <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-1" aria-label="建议版本">
          {revisions.map(entry => <Button key={entry.revision} variant={entry === item ? 'secondary' : 'ghost'}
            aria-pressed={entry === item} onClick={() => select(entry.revision)}>
            第 {entry.revision} 版{entry === current ? ' · 当前' : ''}
          </Button>)}
        </div>
        <div className="space-y-3" key={item.revision}>
          <p className="text-xs text-muted-foreground">{item.recordedAt} · {item.packId} {item.packVersion}</p>
          <h3 className="font-semibold">{item.guidance.title}</h3>
          <p>{item.guidance.explanation}</p>
          <p className="text-warning">{item.guidance.limitation}</p>
          <h4 className="font-medium">当时的依据</h4>
          {(item.complaint.facts?.length ? item.complaint.facts : [item.complaint]).map((fact, index) =>
            <p key={index}>诊前第 {fact.turn} 轮 · v{fact.version}　{fact.quote}</p>)}
          {item.interview?.map(turn => <p key={turn.turnId}>{turn.speaker === 'patient' ? '患者' : '医生'}　{turn.text}</p>)}
          {item.evidence.map(fact => <p key={fact.factId}>
            {fact.external ? '外院已核验' : '本次就诊'} · {fact.label} · v{fact.version}　{fact.value}
          </p>)}
          <a className="block text-info underline" target="_blank" rel="noreferrer"
            href={'https://www.nice.org.uk/guidance/cg95/chapter/Recommendations#cg95-' + item.guidance.clause.replaceAll('.', '_')}>
            NICE CG95 §{item.guidance.clause}
          </a>
          <Button size="sm" variant="outline" onClick={() => ask(item)}>就这条建议问助手</Button>
          {failed && <p role="status">未发送，请先核对当前助手会话。</p>}
        </div>
      </div>
    </SourceWindow>}
  </section>
}
