import { useAttachments } from './attachments.tsx'
import { useState } from 'react'
import { Check, ChevronRight, Paperclip } from 'lucide-react'
import { Review, SummaryBar } from './review.tsx'
import { time } from './task.ts'
import { recipient, Registration } from './registration-header.tsx'
import { Composer, Conversation } from './conversation.tsx'
import type { Task, Send } from './task.ts'

export function Previsit({ view, send, page }: { view: Task; page: string; send: Send }) {
  const [review, setReview] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  async function submit() {
    setSubmitting(true)
    if (await send({ action: 'submit' })) {
      update('')
      setReview(false)
    } else setError(true)
    setSubmitting(false)
  }
  const [manual, change] = useState<boolean>()
  const family = manual ?? (!!view.speakingFor && view.speakingFor !== 'self')
  const [text, update] = useState('')
  const [pending, setPending] = useState('')
  const [error, setError] = useState(false)
  const [dismissed, setDismissed] = useState<number>()
  const dismiss = () => setDismissed(view.revision)
  const { upload, overlay, thread, documents, count, active } = useAttachments(page, dismiss, view.messages.length + Number(!!view.receipt), view.waiting?.phase, view.visitFacts.clues)
  async function answer(value: string, guide = false) {
    if (pending || view.receipt || !value.trim()) return
    dismiss()
    setError(false)
    setPending(value.trim())
    const keepDraft = value !== text && !!text
    if (!keepDraft) update('')
    const ok = await send({
      action: 'message',
      text: value.trim(),
      ...(guide && { source: 'guide' }),
      ...(manual !== undefined && { respondent: manual ? 'family' : 'self' }),
    })
    if (!ok) {
      if (!keepDraft) update(value)
      setError(true)
    }
    setPending('')
  }
  return (
    <div className="app">
      <Registration view={view} compact={!!view.messages.length || !!pending} family={family} change={change} />
      <Conversation thread={thread} draft={!!text} view={view} show={!text && dismissed !== view.revision} pending={pending} answer={answer}>
        {view.receipt && (
          <div className="receipt">
            <div className="ico">
              <Check />
            </div>
            <div>
              <div className="t">已交给医生 · {time(view.receipt.handedAt)}</div>
              <div className="s">{recipient(view)}</div>
            </div>
            <button className="go" aria-label="查看" onClick={() => setReview(true)}>
              <ChevronRight />
            </button>
          </div>
        )}
        {view.receipt && thread.get(view.messages.length + 1)}
      </Conversation>
      {overlay}
      {review && !active && (
        <Review
          view={view}
          close={() => setReview(false)}
          submit={submit}
          reply={(value) => {
            setReview(false)
            void answer(value)
          }}
          text={text}
          upload={upload}
          documents={documents}
          busy={submitting || !!pending}
        />
      )}
      <div className="bottom">
        {view.receipt ? (
          <div className="readonly-bar">
            <button className="btn ghost block" onClick={upload}>
              <Paperclip />
              补充资料
            </button>
          </div>
        ) : (
          (!!view.messages.length || count > 0) && <SummaryBar view={view} documents={count} open={() => setReview(true)} />
        )}
        {error && <p role="alert">发送未能送达，您的输入已保留，请点击发送重试。</p>}
        {!view.receipt && (
          <Composer
            text={text}
            update={(value) => {
              dismiss()
              update(value)
            }}
            dismiss={dismiss}
            upload={upload}
            send={() => void answer(text)}
            busy={!!pending}
            voiceAllowed={!!view.waiting?.voiceAllowed}
          />
        )}
      </div>
    </div>
  )
}
