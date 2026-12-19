import { useState } from 'react'
import type { PrevisitReport, PrevisitReportItem } from '@clinmesh/contracts/patient-channel'
import { ChevronDownIcon, FileTextIcon } from './icons.tsx'

const label: Record<PrevisitReportItem['status'], string> = {
  high: '↑ 偏高', low: '↓ 偏低', marked: '原单异常', within: '范围内', unknown: '待核对', conflict: '标记冲突',
}

function ResultRow({ item }: { readonly item: PrevisitReportItem }) {
  return (
    <li className="cm-report-row" data-result={item.status}>
      <div className="cm-report-line">
        <strong>{item.name}</strong>
        <span className="cm-report-status">{item.status === 'within' && !item.reference ? '原单正常' : label[item.status]}</span>
      </div>
      <div className="cm-report-reading">{item.value}</div>
      {item.reference && <div className="cm-report-reference">参考范围 {item.reference}</div>}
      {item.explanation && <p className="cm-report-explanation">{item.explanation}</p>}
    </li>
  )
}

export function PrevisitReportCard({ report, onPreview }: {
  readonly report: PrevisitReport
  readonly onPreview: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [all, setAll] = useState(false)
  const title = report.kind === 'lab' ? '检验报告摘录' : '检查报告摘录'
  const highlighted = report.items.filter(item => !['unknown', 'within'].includes(item.status))
  const focused = highlighted.length > 0 && highlighted.length < report.items.length
  const rows = focused && !all ? highlighted : report.items
  const visible = expanded ? rows : rows.slice(0, 3)
  return (
    <section aria-label={title} className="cm-report">
      <header className="cm-report-head">
        <span className="cm-report-symbol"><FileTextIcon /></span>
        <h3>{title}</h3>
        <span className="cm-report-source">AI 整理</span>
      </header>
      <p className="cm-report-summary">{report.summary}</p>
      {focused && (
        <div className="cm-report-views" role="group" aria-label="筛选结果">
          <button type="button" aria-pressed={!all} onClick={() => { setAll(false); setExpanded(false) }}>
            重点项 {highlighted.length}
          </button>
          <button type="button" aria-pressed={all} onClick={() => { setAll(true); setExpanded(false) }}>
            全部 {report.items.length}
          </button>
        </div>
      )}
      <ul className="cm-report-list">
        {visible.map((item, index) => <ResultRow key={index} item={item} />)}
      </ul>
      {rows.length > 3 && (
        <button type="button" className="cm-report-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起明细' : `展开其余 ${rows.length - 3} 项`} <ChevronDownIcon />
        </button>
      )}
      <footer>
        <p>仅展示能识别的内容，可能有遗漏。请对照原单核实，单项异常不能确定病因。</p>
        <button type="button" onClick={onPreview}>核对原图</button>
      </footer>
    </section>
  )
}

export function PrevisitMedicationCard({ text, onPreview }: {
  readonly text: string
  readonly onPreview: () => void
}) {
  const entries = text.replace(/^药盒摘录：/u, '').split('；')
  return (
    <section aria-label="药盒摘要" className="cm-report">
      <header className="cm-report-head">
        <span className="cm-report-symbol"><FileTextIcon /></span>
        <h3>药盒摘要</h3>
        <span className="cm-report-source">AI 整理</span>
      </header>
      <ul className="cm-report-list">
        {entries.map((entry, index) => (
          <li className="cm-report-row" key={index}><strong>{entry}</strong></li>
        ))}
      </ul>
      <footer>
        <p>请核对药名和包装规格。规格不代表服用剂量。</p>
        <button type="button" onClick={onPreview}>核对原图</button>
      </footer>
    </section>
  )
}
