import { useState } from 'react'
import type { PrevisitReport, PrevisitReportItem } from '@clinmesh/contracts/patient-channel'
import { ChevronDownIcon, FileTextIcon } from './icons.tsx'

function ResultRow({ item }: { readonly item: PrevisitReportItem }) {
  return (
    <li className="cm-report-row">
      <div className="cm-report-line">
        <strong>{item.name}</strong>
        {item.flag && <span className="cm-report-status">原单标记 {item.flag}</span>}
      </div>
      <div className="cm-report-reading">{item.value}</div>
      {item.reference && <div className="cm-report-reference">参考范围 {item.reference}</div>}
    </li>
  )
}

export function PrevisitReportCard({ report, onPreview }: {
  readonly report: PrevisitReport
  readonly onPreview: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const title = report.kind === 'lab' ? '检验报告识别结果' : '检查报告识别结果'
  const rows = report.items
  const visible = expanded ? rows : rows.slice(0, 3)
  return (
    <section aria-label={title} className="cm-report">
      <header className="cm-report-head">
        <span className="cm-report-symbol"><FileTextIcon /></span>
        <h3>{title}</h3>
        <span className="cm-report-source">AI 识别</span>
      </header>
      <ul className="cm-report-list">
        {visible.map((item, index) => <ResultRow key={index} item={item} />)}
      </ul>
      {rows.length > 3 && (
        <button type="button" className="cm-report-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起明细' : `展开其余 ${rows.length - 3} 项`} <ChevronDownIcon />
        </button>
      )}
      <footer>
        <p>识别内容可能有误，请以原报告为准。</p>
        <button type="button" onClick={onPreview}>核对原图</button>
      </footer>
    </section>
  )
}
