import { useState } from 'react'
import { Check, ChevronDown, FileText, Pencil, Pill, RefreshCw, X } from 'lucide-react'
import type { DocumentRecognition, RecognitionReportItem } from '@clinmesh/contracts/patient-channel'

export type MaterialCorrection = {
  source?: string | undefined
  date?: string | undefined
  note?: string | undefined
}

export type MedicationBoxVerification = {
  usage: 'active' | 'stopped' | 'unsure'
  frequency?: string | undefined
  dose?: string | undefined
}

export type MaterialCardState = {
  confirmed?: boolean | undefined
  correction?: MaterialCorrection | undefined
  medicationVerification?: MedicationBoxVerification | undefined
}

const itemStatusLabel: Record<NonNullable<RecognitionReportItem['status']>, string> = {
  high: '↑ 偏高',
  low: '↓ 偏低',
  marked: '原单异常',
  within: '范围内',
  unknown: '待核对',
  conflict: '标记冲突',
}

const usageLabel: Record<MedicationBoxVerification['usage'], string> = {
  active: '目前在用',
  stopped: '已停用或未在用',
  unsure: '不确定',
}

function formatItemFlag(item: RecognitionReportItem): string {
  if (item.status && item.flag) {
    if (item.status === 'within' && !item.reference) return `原单正常 · ${item.flag}`
    const mapped = itemStatusLabel[item.status]
    return mapped.includes(item.flag) ? mapped : `${mapped} · ${item.flag}`
  }
  if (item.flag) return item.flag
  if (item.status) return item.status === 'within' && !item.reference ? '原单正常' : itemStatusLabel[item.status]
  return ''
}

function isHighlighted(item: RecognitionReportItem): boolean {
  if (item.status) return !['within', 'unknown'].includes(item.status)
  return Boolean(item.flag && item.flag !== '正常')
}

function DuplicateBanner({ duplicateOf }: { duplicateOf?: string | undefined }) {
  if (!duplicateOf) return null
  return (
    <p className="cm-mat-duplicate" role="status">
      提示：与已上传资料（{duplicateOf.slice(0, 8)}）内容重复，请确认是否需要保留。
    </p>
  )
}

function PdfOriginalLink({ isPdf, pdfUrl, pdfName }: { isPdf: boolean; pdfUrl?: string | undefined; pdfName?: string | undefined }) {
  if (!isPdf || !pdfUrl) return null
  return (
    <a className="cm-mat-link" download={pdfName ?? 'document.pdf'} href={pdfUrl}>
      下载 PDF 原件
    </a>
  )
}

function ReportItemRow({ item }: { item: RecognitionReportItem }) {
  const flagText = formatItemFlag(item)
  return (
    <li className="cm-mat-row" data-result={item.status ?? 'unknown'}>
      <div className="cm-mat-row-head">
        <strong>{item.name}</strong>
        {flagText && <span className="cm-mat-flag">{flagText}</span>}
      </div>
      <div className="cm-mat-reading">
        {item.value}
        {item.unit ? ` ${item.unit}` : ''}
      </div>
      {item.reference && <div className="cm-mat-ref">参考范围 {item.reference}</div>}
      {item.explanation && <p className="cm-mat-explain">{item.explanation}</p>}
    </li>
  )
}

export type MaterialCardProps = {
  recognition?: DocumentRecognition | undefined
  fileName: string
  pages: number
  isPdf: boolean
  pdfUrl?: string | undefined
  duplicateOf?: string | undefined
  recognizing?: boolean | undefined
  recognitionError?: boolean | undefined
  cardState?: MaterialCardState | undefined
  onPreview: () => void
  onReRecognize: () => void
  onConfirm?: (() => void) | undefined
  onCorrect?: ((correction: MaterialCorrection) => void) | undefined
  onVerifyMedication?: ((verification: MedicationBoxVerification) => void) | undefined
  onDelete?: (() => void) | undefined
}

export function ReportMaterialCard({
  recognition,
  fileName,
  pages,
  isPdf,
  pdfUrl,
  duplicateOf,
  recognizing,
  recognitionError,
  cardState,
  onPreview,
  onReRecognize,
  onConfirm,
  onCorrect,
}: MaterialCardProps) {
  const [expanded, setExpanded] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [editing, setEditing] = useState(false)

  const displayName = recognition?.name ?? fileName
  const displaySource = cardState?.correction?.source ?? recognition?.source ?? '机构待核对'
  const displayDate = cardState?.correction?.date ?? recognition?.date ?? ''
  const [draftSource, setDraftSource] = useState(displaySource)
  const [draftDate, setDraftDate] = useState(displayDate)
  const [draftNote, setDraftNote] = useState(cardState?.correction?.note ?? '')

  const items = recognition?.reportItems ?? []
  const highlighted = items.filter(isHighlighted)
  const focused = highlighted.length > 0 && highlighted.length < items.length
  const filteredRows = focused && !showAll ? highlighted : items
  const visibleRows = expanded ? filteredRows : filteredRows.slice(0, 3)
  const title = recognition?.reportKind === 'exam' ? '检查报告摘录' : '检验报告摘录'
  const effectiveDuplicate = duplicateOf ?? recognition?.duplicateOf

  return (
    <section aria-label={title} className="cm-mat-card" data-category="report">
      <header className="cm-mat-head">
        <span className="cm-mat-ico" aria-hidden="true"><FileText size={16} /></span>
        <div className="cm-mat-title-wrap">
          <h3>{displayName.startsWith('外院') ? displayName : `外院${displayName}`}</h3>
          <span className="cm-mat-meta">
            {displaySource}{displayDate ? ` · ${displayDate}` : ''} · {pages} 页
          </span>
        </div>
        <span className={cardState?.confirmed ? 'badge cm-mat-badge-ok' : 'badge pending'}>
          {cardState?.confirmed ? '已确认 · 待医生核对' : '待医生核对'}
        </span>
      </header>

      <DuplicateBanner duplicateOf={effectiveDuplicate} />
      {recognitionError && <p className="cm-mat-error" role="alert">重识别未完成，请稍后重试或核对原件。</p>}
      {recognition?.summary && <p className="cm-mat-summary">{recognition.summary}</p>}
      {cardState?.correction?.note && (
        <p className="cm-mat-correction-note">已补充纠错：{cardState.correction.note}</p>
      )}

      {focused && (
        <div className="cm-mat-tabs" role="group" aria-label="筛选结果">
          <button
            type="button"
            aria-pressed={!showAll}
            onClick={() => {
              setShowAll(false)
              setExpanded(false)
            }}
          >
            重点项 {highlighted.length}
          </button>
          <button
            type="button"
            aria-pressed={showAll}
            onClick={() => {
              setShowAll(true)
              setExpanded(false)
            }}
          >
            全部 {items.length}
          </button>
        </div>
      )}

      {visibleRows.length > 0 && (
        <ul className="cm-mat-list">
          {visibleRows.map((item, idx) => <ReportItemRow key={`${item.name}:${idx}`} item={item} />)}
        </ul>
      )}

      {filteredRows.length > 3 && (
        <button
          type="button"
          className="cm-mat-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          {expanded ? '收起明细' : `展开其余 ${filteredRows.length - 3} 项`}
          <ChevronDown size={14} className={expanded ? 'cm-mat-chevron open' : 'cm-mat-chevron'} />
        </button>
      )}

      {editing && (
        <form
          className="cm-mat-form"
          aria-label="报告纠错"
          onSubmit={(event) => {
            event.preventDefault()
            onCorrect?.({
              source: draftSource.trim() || undefined,
              date: draftDate.trim() || undefined,
              note: draftNote.trim() || undefined,
            })
            setEditing(false)
          }}
        >
          <label className="cm-mat-field">
            <span>报告机构</span>
            <input
              type="text"
              maxLength={120}
              data-agent-secret=""
              value={draftSource}
              onChange={(event) => setDraftSource(event.currentTarget.value)}
            />
          </label>
          <label className="cm-mat-field">
            <span>报告日期</span>
            <input
              type="date"
              data-agent-secret=""
              value={draftDate}
              onChange={(event) => setDraftDate(event.currentTarget.value)}
            />
          </label>
          <label className="cm-mat-field">
            <span>纠错说明</span>
            <input
              type="text"
              maxLength={240}
              placeholder="如有数值或项目误差请注明"
              data-agent-secret=""
              value={draftNote}
              onChange={(event) => setDraftNote(event.currentTarget.value)}
            />
          </label>
          <div className="cm-mat-form-actions">
            <button type="submit" className="btn accent">保存纠错</button>
            <button type="button" className="btn ghost" onClick={() => setEditing(false)}>取消</button>
          </div>
        </form>
      )}

      <footer className="cm-mat-foot">
        <p className="cm-mat-disclaimer">仅展示能识别的内容，可能有遗漏。请对照原单核实，单项异常不能确定病因。</p>
        <div className="cm-mat-actions">
          {onConfirm && (
            <button type="button" className="cm-mat-btn primary" onClick={onConfirm}>
              <Check size={14} />
              {cardState?.confirmed ? '已确认' : '确认摘录'}
            </button>
          )}
          {onCorrect && (
            <button
              type="button"
              className="cm-mat-btn"
              onClick={() => {
                setDraftSource(displaySource)
                setDraftDate(displayDate)
                setDraftNote(cardState?.correction?.note ?? '')
                setEditing(prev => !prev)
              }}
            >
              <Pencil size={14} />
              纠错
            </button>
          )}
          <button type="button" className="cm-mat-btn" disabled={recognizing} onClick={onReRecognize}>
            <RefreshCw size={14} />
            {recognizing ? '识别中…' : '重识别'}
          </button>
          <button type="button" className="cm-mat-btn" onClick={onPreview}>
            {isPdf ? '查看原件' : '查看原图'}
          </button>
          <PdfOriginalLink isPdf={isPdf} pdfUrl={pdfUrl} pdfName={fileName} />
        </div>
      </footer>
    </section>
  )
}

export function MedicationBoxMaterialCard({
  recognition,
  fileName,
  pages,
  isPdf,
  pdfUrl,
  duplicateOf,
  recognizing,
  recognitionError,
  cardState,
  onPreview,
  onReRecognize,
  onVerifyMedication,
}: MaterialCardProps) {
  const initial = cardState?.medicationVerification
  const [usage, setUsage] = useState<MedicationBoxVerification['usage']>(initial?.usage ?? 'unsure')
  const [frequency, setFrequency] = useState(initial?.frequency ?? '')
  const [dose, setDose] = useState(initial?.dose ?? '')
  const meds = recognition?.medications ?? []
  const effectiveDuplicate = duplicateOf ?? recognition?.duplicateOf

  return (
    <section aria-label="药盒包装信息" className="cm-mat-card" data-category="medication-box">
      <header className="cm-mat-head">
        <span className="cm-mat-ico" aria-hidden="true"><Pill size={16} /></span>
        <div className="cm-mat-title-wrap">
          <h3>药盒包装信息 · {recognition?.name ?? fileName}</h3>
          <span className="cm-mat-meta">
            {recognition?.source ?? '药盒照片'}{recognition?.date ? ` · ${recognition.date}` : ''} · {pages} 页
          </span>
        </div>
        <span className={initial ? 'badge cm-mat-badge-ok' : 'badge pending'}>
          {initial ? `已核实：${usageLabel[initial.usage]}` : '待单独核实'}
        </span>
      </header>

      <DuplicateBanner duplicateOf={effectiveDuplicate} />
      {recognitionError && <p className="cm-mat-error" role="alert">重识别未完成，请稍后重试或核对原图。</p>}

      <p className="cm-mat-warn">
        仅展示药盒包装信息，不代表当前正在服用；规格不代表实际服用剂量，不会自动记为在用药。
      </p>

      {meds.length > 0 ? (
        <ul className="cm-mat-list">
          {meds.map((med, idx) => (
            <li key={`${med.name}:${idx}`} className="cm-mat-row">
              <div className="cm-mat-row-head">
                <strong>{med.name}</strong>
                {med.specification && <span className="cm-mat-spec">{med.specification}</span>}
              </div>
              {med.genericName && <div className="cm-mat-ref">通用名：{med.genericName}</div>}
              {med.manufacturer && <div className="cm-mat-ref">厂家：{med.manufacturer}</div>}
              {med.packageDirections && <p className="cm-mat-explain">包装标注：{med.packageDirections}</p>}
            </li>
          ))}
        </ul>
      ) : (
        recognition?.summary && <p className="cm-mat-summary">{recognition.summary}</p>
      )}

      <form
        className="cm-mat-form"
        aria-label="单独核实实际使用情况"
        onSubmit={(event) => {
          event.preventDefault()
          onVerifyMedication?.({
            usage,
            ...(usage === 'active' && frequency.trim() ? { frequency: frequency.trim() } : {}),
            ...(usage === 'active' && dose.trim() ? { dose: dose.trim() } : {}),
          })
        }}
      >
        <div className="cm-mat-verify-title">请单独核实实际使用情况</div>
        <div className="cm-mat-tabs" role="group" aria-label="是否正在服用">
          {(['active', 'stopped', 'unsure'] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={usage === option}
              onClick={() => setUsage(option)}
            >
              {usageLabel[option]}
            </button>
          ))}
        </div>

        {usage === 'active' && (
          <div className="cm-mat-form-grid">
            <label className="cm-mat-field">
              <span>服用频率</span>
              <input
                type="text"
                maxLength={64}
                placeholder="如：每日一次"
                data-agent-secret=""
                value={frequency}
                onChange={(event) => setFrequency(event.currentTarget.value)}
              />
            </label>
            <label className="cm-mat-field">
              <span>每次剂量</span>
              <input
                type="text"
                maxLength={64}
                placeholder="如：5 mg / 1 片"
                data-agent-secret=""
                value={dose}
                onChange={(event) => setDose(event.currentTarget.value)}
              />
            </label>
          </div>
        )}

        <button type="submit" className="cm-mat-btn primary">
          确认用药核实
        </button>
      </form>

      <footer className="cm-mat-foot">
        <div className="cm-mat-actions">
          <button type="button" className="cm-mat-btn" disabled={recognizing} onClick={onReRecognize}>
            <RefreshCw size={14} />
            {recognizing ? '识别中…' : '重识别'}
          </button>
          <button type="button" className="cm-mat-btn" onClick={onPreview}>
            {isPdf ? '查看原件' : '查看原图'}
          </button>
          <PdfOriginalLink isPdf={isPdf} pdfUrl={pdfUrl} pdfName={fileName} />
        </div>
      </footer>
    </section>
  )
}

export function GeneralMaterialCard({
  recognition,
  fileName,
  pages,
  isPdf,
  pdfUrl,
  duplicateOf,
  recognizing,
  recognitionError,
  onPreview,
  onReRecognize,
  onDelete,
}: MaterialCardProps) {
  const category = recognition?.category ?? (recognizing ? 'other' : 'unrecognized')
  const effectiveDuplicate = duplicateOf ?? recognition?.duplicateOf
  const title = recognizing
    ? '正在识别资料…'
    : category === 'prescription'
      ? `外院处方 · ${recognition?.name ?? fileName}`
      : category === 'other'
        ? recognition?.name ?? fileName
        : category === 'irrelevant'
          ? '似乎与本次就诊无关'
          : '未能识别'
  const message = recognizing
    ? '上传已完成，您可以继续对话，识别完成后会自动展示摘录。'
    : category === 'prescription'
      ? '处方记录不代表当前正在服用，医生会与您核对实际用药。'
      : category === 'other'
        ? recognition?.summary ?? '仅作参考资料，等待医生核对原件。'
        : category === 'irrelevant'
          ? '不会自动带入诊前问诊，如误传可以删除。'
          : isPdf ? '未能识别，医生会查看原件。' : '未能识别，医生会查看原图。'

  return (
    <section aria-label={title} className="cm-mat-card" data-category={recognizing ? 'recognizing' : category}>
      <header className="cm-mat-head">
        <span className="cm-mat-ico" aria-hidden="true"><FileText size={16} /></span>
        <div className="cm-mat-title-wrap">
          <h3>{title}</h3>
          <span className="cm-mat-meta">
            {recognition?.source ? `${recognition.source} · ${recognition.date} · ` : `${fileName} · `}{pages} 页
          </span>
        </div>
        <span className="badge pending">
          {recognizing ? '识别中' : category === 'irrelevant' ? '无关资料' : '待医生核对'}
        </span>
      </header>

      <DuplicateBanner duplicateOf={effectiveDuplicate} />
      {recognitionError && <p className="cm-mat-error" role="alert">识别暂时失败，您可以点击重识别或保留给医生查看原件。</p>}
      <p className="cm-mat-summary">{message}</p>

      <footer className="cm-mat-foot">
        <div className="cm-mat-actions">
          {category === 'irrelevant' && onDelete && (
            <button type="button" className="cm-mat-btn danger" data-agent-confirm="" onClick={onDelete}>
              <X size={14} />
              删除
            </button>
          )}
          <button type="button" className="cm-mat-btn" disabled={recognizing} onClick={onReRecognize}>
            <RefreshCw size={14} />
            {recognizing ? '识别中…' : '重识别'}
          </button>
          <button type="button" className="cm-mat-btn" onClick={onPreview}>
            {isPdf ? '查看原件' : '查看原图'}
          </button>
          <PdfOriginalLink isPdf={isPdf} pdfUrl={pdfUrl} pdfName={fileName} />
        </div>
      </footer>
    </section>
  )
}

export function MaterialCard(props: MaterialCardProps) {
  if (props.recognizing || !props.recognition) {
    return <GeneralMaterialCard {...props} />
  }
  const category = props.recognition.category
  if (category === 'report' || (!category && props.recognition.reportItems?.length)) {
    return <ReportMaterialCard {...props} />
  }
  if (category === 'medication-box' || (!category && props.recognition.medications?.length)) {
    return <MedicationBoxMaterialCard {...props} />
  }
  return <GeneralMaterialCard {...props} />
}
