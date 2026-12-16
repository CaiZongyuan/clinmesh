import { Camera, ClipboardList, Mic, Paperclip } from 'lucide-react'
import { Suspense, useEffect, useRef, useState } from 'react'
import { intakeControls, intakeInputSchema, type IntakeInput, type IntakeView, type ReviewItem } from '@clinmesh/contracts/patient-channel'
import { LazyPatientOpenUiRenderer, type PrevisitIntakeAction } from '@clinmesh/openui/patient'
import { CompactRegistrationBar } from './registration-header.tsx'
import { RoleCard } from './role-card.tsx'

export interface ReplyDraft {
  revision?: number
  text?: string
  correction?: string
  target?: ReviewItem
  review?: boolean
  attachments?: number
}

export interface PendingTurn {
  action: IntakeInput['action']
  text?: string
}
type Active = Extract<IntakeView, { status: 'active' }>
type Speech = {
  lang: string
  onresult: (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void
  onerror: () => void
  onend: () => void
  start(): void
  abort(): void
}
type SpeechConstructor = new () => Speech

const MAX_CLIENT_CONVERSATION_TURNS = 60

export function Conversation({ view, busy, reply, send, upload, pendingTurn, sendError, restoreGeneration = 0, onClearSendError }: {
  view: Active
  busy: boolean
  reply: ReplyDraft
  send: (input: IntakeInput) => void
  upload: (camera: boolean) => void
  pendingTurn?: PendingTurn | undefined
  sendError?: string | undefined
  restoreGeneration?: number | undefined
  onClearSendError?: (() => void) | undefined
}) {
  const { revision, history = [], card } = view
  const [text, setText] = useState(reply.text ?? '')
  const [correction, setCorrection] = useState(reply.correction ?? '')
  const [review, setReview] = useState(reply.review ?? (card.id === 'review' || history.at(-1)?.item === 'correction'))
  const [editing, setEditing] = useState(!!reply.correction || !!reply.target)
  const selected = view.phrases?.find(phrase => phrase.item === reply.target)
  const [expanded, setExpanded] = useState(false)
  const [notice, setNotice] = useState('')
  const [listening, setListening] = useState(false)
  const thread = useRef<HTMLDivElement>(null)
  const nearBottomRef = useRef(true)
  const recognition = useRef<Speech | undefined>(undefined)
  useEffect(() => () => { recognition.current?.abort(); recognition.current = undefined }, [])
  useEffect(() => {
    if (restoreGeneration <= 0) return
    setText(reply.text ?? '')
    setCorrection(reply.correction ?? '')
  }, [restoreGeneration, reply])
  useEffect(() => {
    const panel = thread.current
    if (!panel) return
    if (review && !editing) {
      panel.scrollTop = 0
      return
    }
    if (nearBottomRef.current || pendingTurn !== undefined) {
      panel.scrollTop = panel.scrollHeight
    }
  }, [review, editing, history.length, card.id, pendingTurn?.text, pendingTurn?.action])
  const draft = editing ? correction : text
  const target = selected?.item
  const awaitingReply = Boolean(pendingTurn)
  const control = awaitingReply ? undefined
    : editing ? target === 'duration' || target === 'severity' || target === 'onset' ? intakeControls[target] : undefined
    : !review && !view.openuiProgram && card.control?.item === card.id && card.control.version === card.version ? card.control : undefined
  function update(value: string) {
    onClearSendError?.()
    if (editing) {
      reply.correction = value
      setCorrection(value)
      setNotice('')
      return
    }
    reply.text = value
    setText(value)
    setNotice('')
  }
  function verify(value: boolean) {
    recognition.current?.abort()
    reply.review = value
    setReview(value)
    setNotice('')
  }
  function dictate() {
    const browser = window as Window & { SpeechRecognition?: SpeechConstructor; webkitSpeechRecognition?: SpeechConstructor }
    const Engine = browser.SpeechRecognition ?? browser.webkitSpeechRecognition
    if (!view.voiceAllowed || !Engine) return setNotice('当前无法使用语音，请用文字回复。')
    if (recognition.current) return recognition.current.abort()
    if (!window.confirm('浏览器可能把语音发送到识别服务。转写后请核对再发送。继续吗？')) return
    try {
      const voice = recognition.current = new Engine()
      voice.lang = 'zh-CN'
      voice.onresult = event => {
        if (voice !== recognition.current) return
        update(((editing ? reply.correction : reply.text) ?? '') + (event.results[0]?.[0]?.transcript ?? ''))
      }
      voice.onerror = () => setNotice('语音识别未完成，请用文字回复。')
      voice.onend = () => { recognition.current = undefined; setListening(false) }
      voice.start()
      setListening(true)
    } catch {
      recognition.current = undefined
      setNotice('无法打开麦克风，请用文字回复。')
    }
  }
  function deliver(input: IntakeInput) {
    if (busy || listening) return
    if (!intakeInputSchema.safeParse(input).success) return setNotice('请使用 1 至 500 字的普通文字，不含代码或特殊符号。')
    setNotice('')
    onClearSendError?.()
    send(input)
    if (input.action === 'answer') setText('')
    if (input.action === 'correct') setCorrection('')
  }
  function answer(value: string) {
    const clean = value.replace(/\s+/g, ' ').trim()
    const score = card.kind === 'number' && /^(?:10|[0-9])\s*分?$/.test(clean)
    deliver({ action: 'answer', revision, cardId: card.id, version: card.version, value: score ? Number.parseInt(clean, 10) : clean })
  }
  function handleOpenUiAction(action: PrevisitIntakeAction) {
    if (busy || listening) return
    switch (action.kind) {
      case 'body-regions': {
        if (action.noRadiation) {
          answer(action.labels[0] || '没有牵扯到其他位置')
          return
        }
        if (action.unclear) {
          answer('说不清 / 其他位置')
          return
        }
        const primaryText = action.labels.join('、')
        const radiationText = action.radiationLabels && action.radiationLabels.length > 0
          ? `，放射至${action.radiationLabels.join('、')}`
          : ''
        answer(`${primaryText}${radiationText}`)
        return
      }
      case 'choice': {
        if (action.labels.length > 0) answer(action.labels.join('、'))
        return
      }
      case 'timeline': {
        if (action.label.trim()) answer(action.label)
        return
      }
      case 'scale': {
        if (card.kind === 'number') {
          deliver({ action: 'answer', revision, cardId: card.id, version: card.version, value: action.value })
        } else {
          answer(`${action.value}${action.unit}`)
        }
        return
      }
      case 'confirm': {
        // ConfirmCard submission is strictly reserved for the deterministic review state.
        if (!review) {
          verify(true)
          return
        }
        if (draft.trim()) {
          setNotice('输入框还有未发送的内容，请先发送或清空后再提交。')
          return
        }
        deliver({ action: 'submit', revision })
        return
      }
      case 'edit': {
        verify(true)
        setEditing(true)
        return
      }
    }
  }
  const locked = busy || listening
  const atTurnCap = history.length >= MAX_CLIENT_CONVERSATION_TURNS
  const summaryCount = Math.max(view.phrases?.length ?? 0, history.length)
  function submit() {
    if (!draft.trim()) return
    if (!review) return answer(draft)
    if (!editing) reply.text = ''
    deliver({ action: atTurnCap ? 'submit' : 'correct', revision, target, correction: draft.replace(/\s+/g, ' ').trim() })
  }
  function choose(value: string) {
    if (draft.trim() && !/^\d+(?:分钟|分)$|^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(draft)) {
      setNotice('请先发送或清空输入框里的文字，再使用控件。')
      return
    }
    update(value)
  }
  function digest() {
    const content = view.digest || history.map(entry => entry.answer).join('。') || '其他情况到诊室当面说。'
    const phrases = (view.phrases ?? []).map(phrase => ({ ...phrase, start: content.indexOf(phrase.quote) }))
      .sort((a, b) => a.start - b.start)
    const parts = []
    let offset = 0
    for (const { item, quote, start } of phrases) {
      if (start < offset) continue
      parts.push(content.slice(offset, start), <button key={item} disabled={editing || locked || !!text.trim()}
        onClick={() => { reply.target = item; setEditing(true) }}>{quote}</button>)
      offset = start + quote.length
    }
    return [...parts, content.slice(offset)]
  }
  const hospitalLabel = view.registration?.hospital ?? 'ClinMesh 医院'
  const departmentLabel = view.registration?.department ?? view.department ?? '门诊'
  return <div className="dialogue">
    <header>
      <span aria-hidden="true" className="spark">✦</span>
      <div><h1>AI 预问诊助手</h1><small>{hospitalLabel} · {departmentLabel}</small></div>
      {!review && <button disabled={locked} onClick={() => verify(true)}>先结束</button>}
    </header>
    <CompactRegistrationBar queue={view.queue} registration={view.registration} />
    <RoleCard card={view.roleCard} />
    <div
      className="thread"
      ref={thread}
      aria-live="polite"
      onScroll={event => {
        const el = event.currentTarget
        nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 120
      }}
    >
      {review ? <article className="cm-confirm-review" data-cm-openui-node="ConfirmCard">
        <h2>我整理了一下，您看对吗？</h2>
        {!!view.phrases?.length && <small>点下划线处可以单独修改，或在下方输入框直接用自然语言一次更正多处；原话会完整留给医生核对。</small>}
        <p className="digest">{digest()}</p>
        {!!history.length && <details onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary>查看原话（{history.length} 条）</summary>
          {expanded && history.map(({ question, answer: replyText }, index) => <p key={index}><small>{question}</small>{replyText}</p>)}
        </details>}
        {!!reply.attachments && <p>资料已上传 {reply.attachments} 份，交给医生核对原件。</p>}
        {text.trim() && <small>输入框还有未发送的内容，可返回补充。</small>}
        {editing ? <>
          {selected && <p>把“{selected.quote}”改成什么？</p>}
          <button disabled={locked} className="secondary" onClick={() => { setCorrection(''); delete reply.target; reply.correction = ''; setEditing(false) }}>取消</button>
        </> : <>
          <div className="row">
            <button disabled={locked || !!text.trim()} className="secondary" onClick={() => setEditing(true)}>修改内容</button>
            <button disabled={locked || !!text.trim()} onClick={() => deliver({ action: 'submit', revision })}>确认交给医生</button>
          </div>
          {!atTurnCap && <button disabled={locked} className="again" onClick={() => verify(false)}>再补充几句</button>}
        </>}
        {awaitingReply && (
          <p className="thinking-inline" data-slot="optimistic-turn" role="status">
            <span aria-hidden="true" className="thinking-dots"><i /><i /><i /></span>
            <span>{pendingTurn?.action === 'submit' ? '正在整理并提交给接诊医生…' : '正在保存更正并更新整理结果…'}</span>
          </p>
        )}
      </article> : <>
        <div className="stamp">{view.respondent === 'family' ? '家属代述' : '本人填写'} · {view.queue?.statusLabel ?? '候诊中'}</div>
        {history.map((entry, index) => <div key={index}>
          <p className="bubble">{entry.question}</p><p className="bubble mine">{entry.answer}</p>
        </div>)}
        <p className="bubble">{card.question}</p>
        {!awaitingReply && view.openuiProgram ? (
          <div className="cm-openui-enter mb-3" data-slot="previsit-openui-widget">
            <Suspense fallback={<p className="text-xs text-muted-foreground">正在加载交互卡片…</p>}>
              <LazyPatientOpenUiRenderer
                fallbackText={card.question}
                hidePrompt
                libraryVersion={view.openuiLibraryVersion}
                onIntakeAction={handleOpenUiAction}
                program={view.openuiProgram}
              />
            </Suspense>
          </div>
        ) : null}
        {!awaitingReply && card.id !== 'complaint' && !view.openuiProgram && <div className="hints">{card.options.filter(option => option.id !== 'unchecked').map(option =>
          <button key={option.id} disabled={locked || !!text.trim()} onClick={() => answer(option.label)}>{option.label}</button>)}</div>}
        {awaitingReply && (
          <div className="optimistic-turn" data-slot="optimistic-turn">
            {pendingTurn?.text ? <p className="bubble mine optimistic-mine">{pendingTurn.text}</p> : null}
            <p className="bubble thinking-bubble" role="status">
              <span aria-hidden="true" className="thinking-dots"><i /><i /><i /></span>
              <span>{pendingTurn?.action === 'submit' ? '正在整理并提交给接诊医生…' : 'AI 预问诊助手正在理解并整理回复…'}</span>
            </p>
          </div>
        )}
        {!!reply.attachments && <small>已添加资料 {reply.attachments} 份，待医生核对</small>}
        {view.guidance === 'controlled' && <small>当前使用基础提问，原话交给医生核对。</small>}
      </>}
      {control?.kind === 'scale' && <div className="scale">
        <div className="row items-center">
          <span>不适程度</span>
          <strong>{draft || '未选择（拖动滑块后点发送）'}</strong>
        </div>
        <input aria-label="不适程度" type="range" min={control.min} max={control.max} disabled={locked} value={draft ? (Number.parseInt(draft, 10) || 0) : 0}
          onChange={event => choose(event.currentTarget.value + control.unit)} />
        <div className="row"><small>0 没有不适</small><small>10 非常难受</small></div>
      </div>}
      {control?.kind === 'datetime' && <input disabled={locked} aria-label="起病时间" type="datetime-local" onChange={event => choose(event.currentTarget.value)} />}
      {control?.kind === 'duration' && <label className="scale">持续时间（分钟）
        <input disabled={locked} type="number" inputMode="numeric" min={control.min} max={control.max}
          onChange={event => {
            const node = event.currentTarget
            if (node.value && node.validity.valid) choose(node.value + control.unit)
            else if (node.value) setNotice('请选择 1 至 1440 分钟，或直接用文字描述。')
            else if (draft.endsWith(control.unit)) update('')
          }} />
      </label>}
      {(notice || sendError) && <p role="alert">{notice || sendError}</p>}
    </div>
    {!review && summaryCount > 0 ? (
      <div className="summary-strip border-t border-border bg-card px-3 py-1.5">
        <button
          className="reg-toggle flex w-full items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-1.5 text-xs font-medium text-primary"
          disabled={locked}
          onClick={() => verify(true)}
          type="button"
        >
          <span className="inline-flex items-center gap-1.5">
            <ClipboardList aria-hidden="true" className="size-3.5" />
            <span>已整理 {summaryCount} 项情况 · 查看</span>
          </span>
          <span className="text-muted-foreground">可随时核对修改</span>
        </button>
      </div>
    ) : null}
    <form autoComplete="off" onSubmit={event => { event.preventDefault(); submit() }}>
      <div className="compose">
        <textarea required aria-label={editing ? '更正内容' : '回复'} placeholder="说说您的情况…" rows={2} value={draft} maxLength={500} disabled={busy}
          onChange={event => update(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.shiftKey) { event.preventDefault(); submit() } }} />
        <button disabled={locked || !draft.trim()}>{atTurnCap ? '补充并提交' : editing ? '保存更正' : '发送'}</button>
      </div>
      <div className="tools">
        <button disabled={busy} type="button" onClick={dictate}><Mic aria-hidden="true" />{listening ? '停止' : '语音'}</button>
        <button disabled={locked} type="button" onClick={() => upload(true)}><Camera aria-hidden="true" />拍照</button>
        <button disabled={locked} type="button" onClick={() => upload(false)}><Paperclip aria-hidden="true" />资料</button>
        {!review && <button disabled={locked} type="button" onClick={() => verify(true)}>当面补充</button>}
      </div>
    </form>
  </div>
}
