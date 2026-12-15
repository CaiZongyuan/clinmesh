import { useState, type FormEvent } from 'react'
import type {
  PrevisitIntakeSubmitInput,
  PrevisitIntakeView,
  PrevisitRespondent,
} from '@clinmesh/contracts/patient-channel'

export interface PrevisitContentProps {
  readonly view: PrevisitIntakeView
  readonly busy: boolean
  readonly error: string
  readonly onSubmit: (input: PrevisitIntakeSubmitInput) => Promise<boolean>
}

/**
 * Decoupled placeholder previsit content component.
 * Swapping to the visual AI multi-turn previsit questionnaire only needs to replace this component
 * while preserving `PrevisitApp`'s token exchange, cookie/page binding, desensitized context,
 * and background privacy mask shell.
 */
export function PrevisitContent({
  view,
  busy,
  error,
  onSubmit,
}: PrevisitContentProps) {
  const [editing, setEditing] = useState(false)
  const [respondent, setRespondent] = useState<PrevisitRespondent>(view.respondent ?? 'self')
  const [chiefComplaint, setChiefComplaint] = useState(view.content?.chiefComplaint ?? '')
  const [supplementalNotes, setSupplementalNotes] = useState(view.content?.supplementalNotes ?? '')
  const [localError, setLocalError] = useState('')

  const subjectPronoun = respondent === 'family' ? '患者' : '您'
  const showReceipt = view.status === 'submitted' && !editing

  const contextHeader = (
    <div className="context-bar" aria-label="就诊科室信息">
      <span className="context-chip">{view.context.departmentNameZh}</span>
      {view.context.visitKind === 'revisit' && (
        <span className="context-chip context-chip-subtle">复诊</span>
      )}
    </div>
  )

  if (showReceipt) {
    const receiptPronoun = view.respondent === 'family' ? '患者' : '您'
    return (
      <article className="card" aria-label="预问诊提交回执">
        {contextHeader}
        <h1>诊前预问诊</h1>
        <h2>已提交给接诊医生</h2>
        {view.redFlags.length > 0 && (
          <p className="alert-red" role="alert">
            如{receiptPronoun}当前有持续胸痛、呼吸困难、晕厥、呕血或黑便等急危不适，请立即前往分诊台或急诊就医，不要等待线上反馈。
          </p>
        )}
        <div className="status-banner">
          <div>
            <strong>填写人：</strong>
            {view.respondent === 'family' ? '家属代填' : '本人填写'}
          </div>
          {view.summary && (
            <p className="summary-text">{view.summary}</p>
          )}
        </div>
        <p className="hint hint-spaced">
          医生接诊后将直接看到上述诊前摘要与待补问项；本页不显示患者姓名或院内既往病历。
        </p>
        {error && <p className="alert-error" role="alert">{error}</p>}
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setRespondent(view.respondent ?? 'self')
              setChiefComplaint(view.content?.chiefComplaint ?? '')
              setSupplementalNotes(view.content?.supplementalNotes ?? '')
              setLocalError('')
              setEditing(true)
            }}
          >
            修改后重新提交
          </button>
        </div>
      </article>
    )
  }

  async function submitWithMode(submittedEarly: boolean) {
    const trimmedComplaint = chiefComplaint.trim()
    if (!submittedEarly && !trimmedComplaint) {
      setLocalError(`请先填写${subjectPronoun}本次最主要的不适，或点击「先提交，进诊室当面说」。`)
      return
    }
    setLocalError('')
    const trimmedNotes = supplementalNotes.trim()
    const ok = await onSubmit({
      action: 'submit',
      expectedRevision: view.revision,
      respondent,
      content: {
        kind: 'placeholder-v1',
        chiefComplaint: trimmedComplaint,
        ...(trimmedNotes.length > 0 ? { supplementalNotes: trimmedNotes } : {}),
        ...(submittedEarly ? { submittedEarly: true } : {}),
      },
    })
    if (ok) {
      setEditing(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitWithMode(false)
  }

  const displayedError = localError || error

  return (
    <form className="card" autoComplete="off" onSubmit={handleSubmit}>
      {contextHeader}
      <h1>诊前预问诊</h1>
      <p className="hint">
        花 1 分钟填写病情，医生提前看摘要，进诊室少重复问话；本页不显示个人档案，请勿输入身份证号等敏感信息。
      </p>

      <div className="field">
        <span className="field-label" id="respondent-label">填写人</span>
        <fieldset className="respondent-group" aria-labelledby="respondent-label" disabled={busy}>
          <button
            type="button"
            className="choice"
            aria-pressed={respondent === 'self'}
            onClick={() => setRespondent('self')}
          >
            本人填写
          </button>
          <button
            type="button"
            className="choice"
            aria-pressed={respondent === 'family'}
            onClick={() => setRespondent('family')}
          >
            家属代填
          </button>
        </fieldset>
      </div>

      <div className="field">
        <label className="field-label" htmlFor="previsit-chief-complaint">
          {subjectPronoun}最主要的不适（必填）
        </label>
        <textarea
          id="previsit-chief-complaint"
          maxLength={500}
          disabled={busy}
          autoComplete="off"
          placeholder={`请用一句话描述${subjectPronoun}本次最主要的不适，例如：快走及上坡时胸口发紧 3 周`}
          value={chiefComplaint}
          onChange={event => {
            setChiefComplaint(event.currentTarget.value)
            if (localError) setLocalError('')
          }}
        />
      </div>

      <div className="field">
        <label className="field-label" htmlFor="previsit-supplemental-notes">
          补充说明（选填）
        </label>
        <textarea
          id="previsit-supplemental-notes"
          className="notes"
          maxLength={1000}
          disabled={busy}
          autoComplete="off"
          placeholder={`可补充${subjectPronoun}的起病时间、伴随症状或近期用药；拿不准可留空，进诊室再说`}
          value={supplementalNotes}
          onChange={event => setSupplementalNotes(event.currentTarget.value)}
        />
      </div>

      {displayedError && <p className="alert-error" role="alert">{displayedError}</p>}

      <div className="actions">
        <button type="submit" disabled={busy || chiefComplaint.trim().length === 0}>
          {busy ? '正在提交…' : '提交给医生'}
        </button>
        <button
          type="button"
          className="ghost"
          disabled={busy}
          onClick={() => { void submitWithMode(true) }}
        >
          先提交，进诊室当面说
        </button>
        {editing && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setLocalError('')
              setEditing(false)
            }}
          >
            取消修改
          </button>
        )}
      </div>
    </form>
  )
}
