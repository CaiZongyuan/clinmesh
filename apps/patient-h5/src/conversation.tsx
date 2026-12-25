import { ArrowUp, Mic, Plus } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { AssistantCard } from './presentation.tsx'
import type { PrevisitExtensionSlots } from './previsit-slots.ts'
import { time, type StreamState, type Task } from './task.ts'
import { PrevisitWidgetCard } from './widgets.tsx'

type Speech = {
  lang: string
  onresult: (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void
  onerror: () => void
  onend: () => void
  start(): void
  abort(): void
}
type SpeechConstructor = new () => Speech

export function Composer({
  text,
  update,
  upload,
  send,
  busy,
  voiceAllowed,
  dismiss,
  inputRef,
  placeholder,
  voiceHoldControl,
  slots,
}: {
  text: string
  update: (value: string) => void
  upload: () => void
  send: () => void
  busy: boolean
  voiceAllowed: boolean
  dismiss: () => void
  inputRef?: RefObject<HTMLTextAreaElement | null>
  placeholder?: string | undefined
  voiceHoldControl?: ReactNode
  slots?: PrevisitExtensionSlots | undefined
}) {
  const [notice, setNotice] = useState('')
  const [listening, setListening] = useState(false)
  const recognition = useRef<Speech | undefined>(undefined)
  useEffect(
    () => () => {
      recognition.current?.abort()
      recognition.current = undefined
    },
    [],
  )
  function dictate() {
    const browser = window as Window & { SpeechRecognition?: SpeechConstructor; webkitSpeechRecognition?: SpeechConstructor }
    const Engine = browser.SpeechRecognition ?? browser.webkitSpeechRecognition
    if (!voiceAllowed || !Engine) return setNotice('当前无法使用语音，请用文字回复。')
    if (recognition.current) return recognition.current.abort()
    if (!window.confirm('浏览器可能把语音发送到识别服务。转写后请核对再发送。继续吗？')) return
    try {
      const voice = (recognition.current = new Engine())
      voice.lang = 'zh-CN'
      voice.onresult = (event) => {
        if (voice !== recognition.current) return
        update(text + (event.results[0]?.[0]?.transcript ?? ''))
      }
      voice.onerror = () => setNotice('语音识别未完成，请用文字回复。')
      voice.onend = () => {
        recognition.current = undefined
        setListening(false)
      }
      dismiss()
      voice.start()
      setListening(true)
    } catch {
      recognition.current = undefined
      setNotice('无法打开麦克风，请用文字回复。')
    }
  }

  return (
    <>
      {notice && <p role="status">{notice}</p>}
      <form
        aria-label="消息输入"
        className="composer"
        onSubmit={(e) => {
          e.preventDefault()
          if (text.trim() && !busy) send()
        }}
      >
        <button type="button" className="ic" aria-label="添加资料" onClick={upload}>
          <Plus />
        </button>
        {voiceHoldControl ? (
          voiceHoldControl
        ) : (
          <textarea
            ref={inputRef}
            aria-label="回复"
            className="field"
            rows={1}
            maxLength={4096}
            value={text}
            disabled={busy || listening}
            placeholder={placeholder ?? '直接输入您想说的情况…'}
            data-agent-secret=""
            onChange={(e) => {
              setNotice('')
              update(e.target.value)
            }}
          />
        )}
        {!voiceHoldControl && text.trim() ? (
          <button className="ic send" disabled={busy} aria-label="发送">
            <ArrowUp />
          </button>
        ) : slots?.renderVoiceControl ? (
          slots.renderVoiceControl({ text, update, busy, voiceAllowed, dismiss })
        ) : (
          <button type="button" className="ic" aria-label="语音输入" aria-pressed={listening} disabled={busy} onClick={dictate}>
            <Mic />
          </button>
        )}
      </form>
    </>
  )
}

export function Conversation({
  view,
  pending,
  stream,
  show,
  draft,
  answer,
  onUpload,
  onOpenReview,
  onFocusComposer,
  respondentChoice,
  onSelectRespondent,
  slots,
  thread: attachments,
  children,
}: {
  view: Task
  pending: string
  stream?: StreamState | undefined
  show: boolean
  draft: boolean
  answer: (text: string, guide?: boolean) => void
  onUpload?: () => void
  onOpenReview?: () => void
  onFocusComposer?: () => void
  respondentChoice?: boolean | undefined
  onSelectRespondent?: ((family: boolean) => void) | undefined
  slots?: PrevisitExtensionSlots | undefined
  thread: Map<number, React.ReactNode[]>
  children?: React.ReactNode
}) {
  const thread = useRef<HTMLDivElement>(null)
  const attachmentCount = attachments.get(view.messages.length + Number(!!view.receipt))?.length
  const last = view.turns.at(-1)
  const guides = last?.guides ?? (view.opened ? view.opening.guides : [])
  const interactive = !view.receipt && !pending && !view.turns.some((turn) => turn.needsOnsite)
  const activeWidget = interactive && last && !last.needsOnsite && last.widget?.kind !== 'free_text' ? last.widget ?? undefined : undefined
  useEffect(() => {
    const panel = thread.current
    if (panel) panel.scrollTop = panel.scrollHeight
  }, [
    view.revision,
    pending,
    stream?.phase,
    stream?.preview,
    attachmentCount,
    view.supplements?.length,
    view.unorganizedMessages?.length,
  ])
  return (
    <div ref={thread} className="thread" aria-label="诊前对话" role="log">
      {view.messages[0] && <div className="time">{time(view.messages[0].at)}</div>}
      {view.opened && (
        <div className="msg a">
          <p>{view.opening.reply}</p>
          {slots?.renderReadAloud?.('opening', view.opening.reply)}
          {view.opening.card && <AssistantCard card={view.opening.card} />}
        </div>
      )}
      {view.opened && onSelectRespondent && (
        respondentChoice !== undefined
        || (!view.receipt && view.messages.length === 0 && !pending && !view.speakingFor)
      ) && (
        <>
          <div className="msg a" data-slot="respondent-prompt">
            <p>请问这次是本人填写，还是帮家人填写？</p>
            {respondentChoice === undefined && (
              <PrevisitWidgetCard
                widget={{
                  kind: 'single_choice',
                  id: 'respondent-choice',
                  title: '确认填写人',
                  options: [
                    { id: 'self', label: '本人填写' },
                    { id: 'family', label: '帮家人填写' },
                  ],
                }}
                disabled={draft}
                answer={choice => onSelectRespondent(choice === '帮家人填写')}
              />
            )}
          </div>
          {respondentChoice !== undefined && (
            <>
              <div className="msg p">
                <div className="bubble mine">{respondentChoice ? '帮家人填写' : '本人填写'}</div>
              </div>
              <div className="msg a">
                {respondentChoice
                  ? '好的，帮家人填写。请直接告诉我患者这次最不舒服的情况吧。'
                  : '好的，请直接告诉我您现在最不舒服的情况吧。'}
              </div>
            </>
          )}
        </>
      )}
      {attachments.get(0)}
      {view.messages.map((message, i) => {
        const turn = view.turns[i]
        return (
          <div key={message.sessionId + ':' + message.turn}>
            <div className="msg p">
              <div className="bubble mine" data-source={message.source}>
                {message.text}
              </div>
            </div>
            {turn && (
              <div className="msg a">
                {turn.needsOnsite ? <b>{turn.reply}</b> : turn.reply}
                {slots?.renderReadAloud?.(`${message.sessionId}:${message.turn}`, turn.reply)}
                {turn.presentation && (
                  <AssistantCard card={turn.presentation} disabled={draft} {...(turn === last && interactive && { answer })} />
                )}
                {turn === last && activeWidget && (
                  <PrevisitWidgetCard
                    key={`${view.revision}:${activeWidget.id}`}
                    widget={activeWidget}
                    disabled={draft}
                    answer={value => answer(value)}
                    {...(onUpload ? { onUpload } : {})}
                    {...(onOpenReview ? { onOpenReview } : {})}
                    {...(onFocusComposer ? { onFocusComposer } : {})}
                  />
                )}
              </div>
            )}
            {attachments.get(i + 1)}
          </div>
        )
      })}
      {!pending && !view.receipt && view.pendingMessages && view.pendingMessages.length > 0 && (
        <div data-slot="accepted-pending">
          {view.pendingMessages.map(item => (
            <div key={item.utteranceId}>
              <div className="msg p">
                <div className="bubble mine pending-bubble">{item.text}</div>
              </div>
              <div className="time">已受理，等待整理</div>
            </div>
          ))}
        </div>
      )}
      {pending && (
        <div data-slot="optimistic-turn">
          <div className="msg p">
            <div className="bubble mine">{pending}</div>
          </div>
          {stream?.preview && (
            <div className="msg a stream-preview" data-slot="stream-preview">
              {stream.preview}
              <span className="stream-cursor" aria-hidden="true" />
            </div>
          )}
          <div className="time" data-slot="stream-status">{stream?.label ?? '正在理解并整理回复'}</div>
        </div>
      )}
      {children}
      {interactive && show && last?.mode !== 'raw' && !activeWidget && guides.length > 0 && (
        <div className="sugg" role="group" aria-label="可以这样回复">
          {guides.map((guide) => (
            <button key={guide} onClick={() => answer(guide, true)}>
              {guide}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
