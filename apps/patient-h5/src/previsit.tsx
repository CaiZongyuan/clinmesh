import { useAttachments } from './attachments.tsx'
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, MessageSquarePlus, Paperclip } from 'lucide-react'
import { Review, Sheet, SummaryBar } from './review.tsx'
import { time, type Send, type StreamState, type Task } from './task.ts'
import type { PrevisitExtensionSlots } from './previsit-slots.ts'
import { usePrevisitVoiceUi } from './previsit-voice-ui.tsx'
import { usePrevisitReadAloud } from './use-previsit-read-aloud.tsx'
import { recipient, Registration } from './registration-header.tsx'
import { Composer, Conversation } from './conversation.tsx'

export function Previsit({
  view,
  send,
  page,
  stream,
  slots,
}: {
  view: Task
  page: string
  send: Send
  stream?: StreamState | undefined
  slots?: PrevisitExtensionSlots | undefined
}) {
  const [review, setReview] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [supplementOpen, setSupplementOpen] = useState(false)
  const [supplementText, setSupplementText] = useState('')
  const [supplementBusy, setSupplementBusy] = useState(false)
  const [supplementError, setSupplementError] = useState(false)
  const composerRef = useRef<HTMLTextAreaElement>(null)

  async function submit() {
    if (submitting || pending) return
    setSubmitting(true)
    if (await send({ action: 'submit' })) {
      update('')
      setReview(false)
    } else setError(true)
    setSubmitting(false)
  }
  async function submitSupplement() {
    const trimmed = supplementText.trim()
    if (!trimmed || supplementBusy) return
    setSupplementBusy(true)
    setSupplementError(false)
    const ok = await send({
      action: 'supplement',
      text: trimmed,
      author: family ? 'family' : 'patient',
      source: 'patient-text',
    })
    if (ok) {
      setSupplementText('')
      setSupplementOpen(false)
    } else {
      setSupplementError(true)
    }
    setSupplementBusy(false)
  }
  const [manual, change] = useState<boolean>()
  useEffect(() => {
    change(undefined)
  }, [page])
  const family = manual ?? (!!view.speakingFor && view.speakingFor !== 'self')
  const [text, update] = useState('')
  const [pending, setPending] = useState('')
  const [error, setError] = useState(false)
  const [dismissed, setDismissed] = useState<number>()
  const dismiss = () => setDismissed(view.revision)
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
  const focusComposer = () => composerRef.current?.focus()
  const voiceAllowed = !!view.waiting?.voiceAllowed
  const stopReadAloudRef = useRef<() => void>(() => {})
  const updateDraft = (value: string) => {
    dismiss()
    update(value)
  }
  const latestReadAloud = (() => {
    for (let i = view.messages.length - 1; i >= 0; i -= 1) {
      const message = view.messages[i]
      const turn = view.turns[i]
      if (message && turn && turn.reply.trim()) {
        return { id: `${message.sessionId}:${message.turn}`, text: turn.reply }
      }
    }
    return view.opened && view.opening.reply.trim()
      ? { id: 'opening', text: view.opening.reply }
      : undefined
  })()
  const voiceUi = usePrevisitVoiceUi({
    page,
    voiceAllowed,
    disabled: !!pending || submitting || !!view.receipt,
    receiptActive: !!view.receipt,
    text,
    update: updateDraft,
    onSendSpoken: (spoken) => {
      void answer(spoken)
    },
    dismiss,
    onFocusComposer: focusComposer,
    onStopReadAloud: () => stopReadAloudRef.current(),
  })
  const readAloud = usePrevisitReadAloud({
    page,
    enabled: voiceAllowed,
    blocked: !!pending || submitting || !!view.receipt || voiceUi.active,
    latest: latestReadAloud,
  })
  stopReadAloudRef.current = readAloud.stop
  useEffect(() => {
    if (view.receipt) readAloud.disableAuto()
  }, [view.receipt, readAloud.disableAuto])
  const composedSlots: PrevisitExtensionSlots = {
    headerActions: (readAloud.autoButton || slots?.headerActions) ? (
      <>
        {readAloud.autoButton}
        {slots?.headerActions}
      </>
    ) : undefined,
    renderVoiceControl: slots?.renderVoiceControl ?? voiceUi.renderVoiceControl,
    renderReadAloud: (messageId, reply) => {
      const defaultControl = readAloud.renderReadAloud(messageId, reply)
      const externalControl = slots?.renderReadAloud?.(messageId, reply)
      if (!defaultControl && !externalControl) return null
      if (!externalControl) return defaultControl
      if (!defaultControl) return externalControl
      return (
        <>
          {defaultControl}
          {externalControl}
        </>
      )
    },
  }
  const { upload, overlay, thread, documents, count, active } = useAttachments(
    page,
    dismiss,
    view.messages.length + Number(!!view.receipt),
    view.waiting?.phase,
    view.visitFacts.clues,
    {
      renderReadAloud: composedSlots.renderReadAloud,
      onMaterialAction: (_documentId, action) => {
        const title = action.title?.trim() || '上传资料'
        let summaryText = ''
        if (action.type === 'confirm') {
          summaryText = `我已核对刚上传的「${title}」摘录，内容属实。`
        } else if (action.type === 'correct' && action.correction) {
          const parts = [
            action.correction.source ? `机构应为「${action.correction.source}」` : '',
            action.correction.date ? `日期应为 ${action.correction.date}` : '',
            action.correction.note ? `说明：${action.correction.note}` : '',
          ].filter(Boolean)
          if (parts.length > 0) {
            summaryText = `更正刚上传的「${title}」：${parts.join('，')}。`
          }
        } else if (action.type === 'verify-medication' && action.medicationVerification) {
          const medsLabel = action.medNames && action.medNames.length > 0
            ? action.medNames.join('、')
            : title
          const { usage, frequency, dose } = action.medicationVerification
          if (usage === 'active') {
            const detail = [
              frequency ? `频率：${frequency}` : '',
              dose ? `每次剂量：${dose}` : '',
            ].filter(Boolean).join('，')
            summaryText = detail
              ? `核实上传的药盒（${medsLabel}）：我目前正在服用，${detail}。`
              : `核实上传的药盒（${medsLabel}）：我目前正在服用。`
          } else if (usage === 'stopped') {
            summaryText = `核实上传的药盒（${medsLabel}）：目前已经停用，没有在服用。`
          } else {
            summaryText = `核实上传的药盒（${medsLabel}）：目前不确定是否还在服用。`
          }
        }
        if (!summaryText) return
        if (view.receipt) {
          void send({
            action: 'supplement',
            text: summaryText,
            author: family ? 'family' : 'patient',
            source: 'patient-text',
          })
          return
        }
        void answer(summaryText)
      },
    },
  )
  const receptionHandoff = view.receipt?.method === 'reception'
  const lastTurnWidget = view.turns.at(-1)?.widget
  const legacyFreeTextPlaceholder = !view.receipt && lastTurnWidget?.kind === 'free_text'
    ? lastTurnWidget.placeholder
    : undefined
  return (
    <div className="app">
      <Registration
        view={view}
        compact={!!view.messages.length || !!pending}
        family={family}
        headerActions={composedSlots.headerActions}
      />
      <Conversation
        thread={thread}
        draft={!!text}
        view={view}
        show={!text && dismissed !== view.revision}
        pending={pending}
        stream={stream}
        answer={answer}
        onUpload={upload}
        onOpenReview={() => setReview(true)}
        onFocusComposer={focusComposer}
        respondentChoice={manual}
        onSelectRespondent={change}
        slots={composedSlots}
      >
        {view.receipt && (
          <div className="receipt">
            <div className="ico">
              <Check />
            </div>
            <div className="receipt-body">
              <div className="t">已交给医生 · {time(view.receipt.handedAt)}</div>
              <div className="s">
                {receptionHandoff ? '接诊自动交出 · 未完成核对' : recipient(view)}
                {receptionHandoff && recipient(view) ? ` · ${recipient(view)}` : ''}
              </div>
            </div>
            <button className="go" aria-label="查看" onClick={() => setReview(true)}>
              <ChevronRight />
            </button>
          </div>
        )}
        {view.receipt && view.unorganizedMessages && view.unorganizedMessages.length > 0 && (
          <div className="pv-post-group" data-slot="unorganized-messages">
            <div className="pv-post-title">接诊时已受理 · 未经整理</div>
            {view.unorganizedMessages.map(item => (
              <div key={item.utteranceId} className="pv-post-item">
                <span className="pv-post-meta">{time(item.at)}</span>
                <p>{item.text}</p>
              </div>
            ))}
          </div>
        )}
        {view.receipt && view.supplements && view.supplements.length > 0 && (
          <div className="pv-post-group supplement" data-slot="post-handoff-supplements">
            <div className="pv-post-title">交接后补充</div>
            {view.supplements.map(item => (
              <div key={item.supplementId} className="pv-post-item">
                <span className="pv-post-meta">
                  {item.author === 'family' ? '家属补充' : '本人补充'} · {time(item.at)}
                </span>
                <p>{item.text}</p>
              </div>
            ))}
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
      {supplementOpen && !active && view.receipt && (
        <Sheet
          title="交接后补充说明"
          close={() => {
            if (!supplementBusy) setSupplementOpen(false)
          }}
        >
          <p className="pv-widget-hint">
            原交接记录已锁定，以下补充将单独标注时间与来源提交给接诊医生。
          </p>
          <form
            className="pv-supplement-form"
            onSubmit={(event) => {
              event.preventDefault()
              void submitSupplement()
            }}
          >
            <textarea
              aria-label="补充说明内容"
              className="pv-supplement-input"
              rows={4}
              maxLength={4096}
              data-agent-secret=""
              placeholder="输入需要追加告诉医生的情况…"
              value={supplementText}
              disabled={supplementBusy}
              onChange={(event) => {
                setSupplementError(false)
                setSupplementText(event.currentTarget.value)
              }}
            />
            {supplementError && <p role="alert">补充说明未能送达，您的内容已保留，请重试。</p>}
            <button type="submit" className="btn primary block" disabled={supplementBusy || !supplementText.trim()}>
              提交补充
            </button>
          </form>
        </Sheet>
      )}
      <div className="bottom">
        {view.receipt ? (
          <div className="readonly-bar">
            <button className="btn ghost block" onClick={upload}>
              <Paperclip />
              补充资料
            </button>
            <button
              className="btn ghost block"
              onClick={() => {
                setSupplementError(false)
                setSupplementOpen(true)
              }}
            >
              <MessageSquarePlus />
              补充说明
            </button>
          </div>
        ) : (
          (!!view.messages.length || count > 0) && <SummaryBar view={view} documents={count} open={() => setReview(true)} />
        )}
        {error && <p role="alert">发送未能送达，您的输入已保留，请点击发送重试。</p>}
        {!view.receipt && voiceUi.tray}
        {!view.receipt && (
          <Composer
            inputRef={composerRef}
            text={text}
            update={(value) => {
              voiceUi.clearOnManualEdit()
              dismiss()
              update(value)
            }}
            dismiss={dismiss}
            upload={upload}
            send={() => void answer(text)}
            busy={!!pending}
            voiceAllowed={voiceAllowed}
            placeholder={legacyFreeTextPlaceholder}
            voiceHoldControl={voiceUi.holdControl}
            slots={composedSlots}
          />
        )}
      </div>
    </div>
  )
}
