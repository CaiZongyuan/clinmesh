import { useEffect, useRef, useState } from 'preact/hooks'
import { intakeInputSchema, type IntakeInput, type IntakeView } from '@clinmesh/contracts/patient-channel'

export interface ReplyDraft {
  revision?: number
  text?: string
  correction?: string
  review?: boolean
  attachments?: number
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

const labels: Record<string, string> = {
  complaint: '这次来医院的原因', onset: '开始时间', now: '现在的情况', duration: '每次持续多久',
  severity: '难受程度', medication: '最近吃的药', allergy: '药物过敏', associated: '其他不舒服', review: '补充说明', correction: '更正与补充',
}

export function Conversation({ view, busy, reply, send, upload }: {
  view: Active; busy: boolean; reply: ReplyDraft; send: (input: IntakeInput) => void; upload: (camera: boolean) => void
}) {
  const { revision, history = [], card } = view
  const [text, setText] = useState(reply.text ?? '')
  const [correction, setCorrection] = useState(reply.correction ?? '')
  const [review, setReview] = useState(reply.review ?? (card.id === 'review' || history.at(-1)?.item === 'correction'))
  const [editing, setEditing] = useState(!!reply.correction)
  const [notice, setNotice] = useState('')
  const [listening, setListening] = useState(false)
  const thread = useRef<HTMLDivElement>(null)
  const recognition = useRef<Speech>()
  useEffect(() => () => { recognition.current?.abort(); recognition.current = undefined }, [])
  useEffect(() => {
    const panel = thread.current
    if (panel) panel.scrollTop = review ? 0 : panel.scrollHeight
  }, [review, editing])
  function update(value: string) {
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
        update((reply.text ?? '') + (event.results[0]?.[0]?.transcript ?? ''))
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
    send(input)
  }
  function answer(value: string) {
    const clean = value.replace(/\s+/g, ' ').trim()
    const score = card.kind === 'number' && /^(?:10|[0-9])\s*分?$/.test(clean)
    deliver({ action: 'answer', revision, cardId: card.id, version: card.version, value: score ? Number.parseInt(clean, 10) : clean })
  }
  const locked = busy || listening
  return <div class="dialogue">
    <header>
      <span aria-hidden="true" class="spark">✦</span>
      <div><h1>AI 预问诊助手</h1><small>ClinMesh 医院 · {view.department}</small></div>
      {!review && <button disabled={locked} onClick={() => verify(true)}>先结束</button>}
    </header>
    <div class="thread" ref={thread}>
      {review ? <article>
        <h2>我整理了一下，您看对吗？</h2>
        {!history.length && <p>其他情况到诊室当面说。</p>}
        {history.map(({ item, answer }, index) => <p key={index}><strong>{labels[item]}</strong><br />{answer}</p>)}
        {!!reply.attachments && <p>资料已上传 {reply.attachments} 份，交给医生核对原件。</p>}
        {text.trim() && <small>输入框还有未发送的内容，可返回补充。</small>}
        {editing ? <>
          <label>更正内容<textarea value={correction} maxLength={500} placeholder="请写下需要改正或补充的地方，原话会留给医生核对。"
            onInput={event => { reply.correction = event.currentTarget.value; setCorrection(reply.correction) }} /></label>
          <button disabled={busy || !correction.trim()} onClick={() => deliver({ action: history.length >= 7 ? 'submit' : 'correct',
            revision, correction: correction.replace(/\s+/g, ' ').trim() })}>{history.length >= 7 ? '确认更正并交给医生' : '保存更正'}</button>
          <button disabled={busy} class="secondary" onClick={() => { setCorrection(''); reply.correction = ''; setEditing(false) }}>取消</button>
        </> : <>
          <button disabled={busy} class="secondary" onClick={() => setEditing(true)}>修改内容</button>
          <button disabled={busy} onClick={() => deliver({ action: 'submit', revision })}>确认交给医生</button>
          {history.length < 7 && <button disabled={busy} class="secondary" onClick={() => verify(false)}>再补充几句</button>}
        </>}
      </article> : <>
        <div class="stamp">{view.respondent === 'family' ? '家属代述' : '本人填写'} · 候诊中</div>
        {history.map((entry, index) => <div key={index}>
          <p class="bubble">{entry.question}</p><p class="bubble mine">{entry.answer}</p>
        </div>)}
        <p class="bubble">{card.question}</p>
        {card.kind === 'number' && <div class="scale">不适程度　<strong>{text || '请选择'}</strong>
          <input aria-label="不适程度" type="range" min="0" max="10" value={Number.parseInt(text, 10) || 0}
            onInput={event => update(event.currentTarget.value + '分')} />
          <div class="row"><small>0 没有不适</small><small>10 非常难受</small></div>
        </div>}
        {card.kind === 'time' && <input aria-label="起病时间" type="datetime-local" onInput={event => update(event.currentTarget.value)} />}
        {card.id !== 'complaint' && <div class="hints">{card.options.filter(option => option.id !== 'unchecked').map(option =>
          <button key={option.id} disabled={locked} onClick={() => answer(option.label)}>{option.label}</button>)}</div>}
        {!!reply.attachments && <small>已添加资料 {reply.attachments} 份，待医生核对</small>}
        {view.guidance === 'controlled' && <small>当前按规则提示，原话将交给医生核对。</small>}
      </>}
      {notice && <p role="alert">{notice}</p>}
    </div>
    {!review && <form autoComplete="off" onSubmit={event => { event.preventDefault(); answer(text) }}>
      <div class="compose">
        <textarea required aria-label="回复" placeholder="说说您的情况…" rows={2} value={text} maxLength={500} disabled={busy}
          onInput={event => update(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter' && !event.isComposing && !event.shiftKey) { event.preventDefault(); answer(text) } }} />
        <button disabled={locked || !text.trim()}>发送</button>
      </div>
      <div class="tools">
        <button disabled={busy} type="button" onClick={dictate}>{listening ? '停止' : '语音'}</button>
        <button disabled={locked} type="button" onClick={() => upload(true)}>拍照</button>
        <button disabled={locked} type="button" onClick={() => upload(false)}>资料</button>
        <button disabled={locked} type="button" onClick={() => verify(true)}>当面补充</button>
      </div>
    </form>}
  </div>
}
