import { useState } from 'react'
import { intakeInputSchema, intakeViewSchema, type Card, type IntakeInput, type IntakeView } from '@clinmesh/contracts/patient-channel'
import { Conversation, type ReplyDraft } from './conversation.tsx'
import { RoleCard } from './role-card.tsx'

export type { ReplyDraft }

export async function previsitRequest(page: string, signal: AbortSignal, input?: IntakeInput) {
  const response = await fetch('/api/patient-channel/previsit', {
    cache: 'no-store', signal, headers: { 'X-Patient-Page': page, 'Content-Type': 'application/json' },
    ...(input && { method: 'POST', body: JSON.stringify(intakeInputSchema.parse(input)) }),
  })
  if (response.status === 401 || response.status === 403) return undefined
  if (!response.ok) throw new Error()
  return intakeViewSchema.parse(await response.json())
}

type Send = (input: IntakeInput) => void
function Question({ card, revision, send, busy }: { card: Card; revision: number; send: Send; busy: boolean }) {
  const [answers, setAnswers] = useState<Record<string, string[]>>({})
  const history = card.kind === 'history'
  const groups = history ? card.groups : card.kind === 'multiple' ? [{ id: card.id, label: '可多选', options: card.options }] : []
  const exclusive = (id: string) => ['none', 'unsure', 'unchecked'].includes(id)
  function choose(group: string, id: string) {
    const values = answers[group] ?? []
    const next = values.includes(id) ? values.filter(value => value !== id)
      : exclusive(id) ? [id] : [...values.filter(value => !exclusive(value)), id]
    setAnswers({ ...answers, [group]: next })
  }
  function answer(value: string | number | string[] | Record<string, string[]>) {
    send({ action: 'answer', revision, cardId: card.id, version: card.version, value })
  }
  return <form autoComplete="off" onSubmit={event => {
    event.preventDefault()
    if (groups.length) return answer(history ? answers : answers[card.id]!)
    const field = event.currentTarget.querySelector('input')
    if (field) answer(card.kind === 'number' ? field.valueAsNumber : field.value)
  }}>
    <h2>{card.question}</h2>
    {groups.map(group => <fieldset key={group.id} disabled={busy}>
      <legend>{group.label}</legend>
      {group.options.map(option => <label key={option.id}><input type="checkbox" checked={answers[group.id]?.includes(option.id) ?? false}
        onChange={() => choose(group.id, option.id)} />{option.label}</label>)}
    </fieldset>)}
    {!groups.length && card.kind !== 'single' && <label>{card.unit ? `程度（${card.unit}）` : card.kind === 'time' ? '起病时间' : '请用自己的话描述'}
      <input required disabled={busy} autoComplete="off" type={card.kind === 'time' ? 'datetime-local' : card.kind === 'number' ? 'number' : 'text'}
        {...(card.kind === 'number' ? { min: 0, max: 10, step: 'any' } : { maxLength: 500 })} /></label>}
    {card.kind !== 'single' && <button disabled={busy || groups.some(group => !answers[group.id]?.length)}>{history ? '提交' : '下一题'}</button>}
    {!groups.length && card.options.map(option => <button key={option.id} type="button" disabled={busy}
      className={exclusive(option.id) ? 'secondary' : ''} onClick={() => answer(option.id)}>{option.label}</button>)}
    <button type="button" className="secondary" disabled={busy} onClick={() => send({ action: 'submit', revision })}>先提交，进诊室当面说</button>
  </form>
}

export function Previsit({ view, send, busy, reply, upload }: {
  view: IntakeView; send: Send; busy: boolean; reply: ReplyDraft; upload: (camera: boolean) => void
}) {
  if (view.status === 'submitted') return <article className={view.urgent ? 'alert-red' : ''}>
    {view.urgent ? <p role="alert">请立即联系现场医护人员。不要继续等待线上回复或普通叫号。如果不在医院，请立即寻求急诊帮助，必要时拨打 120。</p>
      : <p>请留意现场叫号。需要补充的情况，可以直接告诉接诊医生。</p>}<h2>已收到</h2></article>
  if (view.status === 'identity') return <div className="welcome">
    <div className="stamp">候诊中 · 本次门诊</div>
    <RoleCard card={view.roleCard} />
    <p className="bubble">您好，我是 AI 预问诊助手。候诊时可以先跟我说说这次哪里不舒服，我会整理好交给医生核对。</p>
    <h2>今天由谁来说明情况？</h2>
    <div className="row">
      <button disabled={busy} onClick={() => send({ action: 'start', revision: 0, respondent: 'self', conversation: true })}>本人填写</button>
      <button className="secondary" disabled={busy} onClick={() => send({ action: 'start', revision: 0, respondent: 'family', conversation: true })}>家属代填</button>
    </div>
  </div>
  if (view.history) return <Conversation key={view.revision} {...{ view, reply, send, busy, upload }} />
  return <Question key={view.revision} card={view.card} revision={view.revision} busy={busy} send={send} />
}
