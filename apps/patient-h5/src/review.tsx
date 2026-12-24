import { formatPatientFact } from '@clinmesh/contracts/visit-fact-display'
import { ChevronRight, ClipboardList, Pencil, Undo, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { people, time, type Task } from './task.ts'
import { recipient } from './registration-header.tsx'

export function Sheet({
  title,
  close,
  children,
  footer,
  full,
}: {
  title: string
  close: () => void
  children: ReactNode
  footer?: ReactNode
  full?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal?.()
    return () => dialog?.close?.()
  }, [])
  return (
    <dialog
      ref={ref}
      className={'sheet' + (full ? ' full' : '')}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget && e.clientY < e.currentTarget.getBoundingClientRect().top) close()
      }}
    >
      <div className="grab" />
      <header>
        <h2>{title}</h2>
        <button className="x" aria-label="关闭" onClick={close}>
          <X />
        </button>
      </header>
      <div className="body">{children}</div>
      {footer && <footer>{footer}</footer>}
    </dialog>
  )
}

type Source = Task['visitFacts']['facts'][number]['sources'][number]
type Row = { text: string; sources: Source[]; edited?: boolean }
function Entry({ row, view, close, save }: { row: Row; view: Task; close: () => void; save: (text: string) => void }) {
  const [text, set] = useState(row.text)
  return (
    <Sheet title="核对这一条" close={close}>
      <div className="src-fact">
        <div className="v">{row.text}</div>
        {!view.receipt && (
          <form
            className="edit"
            onSubmit={(e) => {
              e.preventDefault()
              save(text)
            }}
          >
            <input
              className="inp"
              aria-label="更正内容"
              data-agent-secret=""
              maxLength={2000}
              value={text}
              onChange={(e) => set(e.target.value)}
            />
            <button disabled={!text.trim() || text === row.text} className="btn ghost">
              <Pencil />改
            </button>
          </form>
        )}
      </div>
      <div className="trail">
        {row.sources.map(({ sessionId, turn, quote }, index) => {
          const message = view.messages.find((item) => item.turn === turn && item.sessionId === sessionId)
          if (!message) return null
          const start = message.text.indexOf(quote)
          return (
            <div key={index} className={'step ' + (index === row.sources.length - 1 ? 'now' : 'old')}>
              <div className="meta">{time(message.at)} · 您说的</div>
              <blockquote>
                {message.text.slice(0, start)}
                <mark>{quote}</mark>
                {message.text.slice(start + quote.length)}
              </blockquote>
            </div>
          )
        })}
      </div>
    </Sheet>
  )
}

export function summary(view: Task) {
  const { facts, clues } = view.visitFacts
  const raw = !view.organized
  const questions = [...new Set(view.turns.flatMap((turn) => turn.questions ?? []))].map((text) => ({
    text,
    sources: view.messages.filter((m) => m.text.includes(text)).map((m) => ({ ...m, quote: text })),
  }))
  const rows = (unasked: boolean) =>
    facts
      .filter((f) => (f.status === 'not-asked') === unasked)
      .map((f) => {
        const subject = f.subject === (view.speakingFor ?? 'self') ? '' : f.subject === 'self' ? '我' : people[f.subject]
        const text = subject + formatPatientFact(f)
        return { text, sources: f.sources, edited: !!f.revisions.length }
      })
  const main = rows(false)
  return { raw, main, questions, clues, more: rows(true), count: main.length + questions.length }
}

export function SummaryBar({ view, open, documents }: { view: Task; open: () => void; documents: number }) {
  const { raw, count } = summary(view)
  const end = !!view.turns.at(-1)?.closure
  const showRawOnly = raw && count === 0
  return (
    <button className={'sumbar' + (end ? ' cta' : '')} onClick={open}>
      <ClipboardList size={16} />
      <span>
        {showRawOnly ? (
          <>
            已记下 <b>{view.messages.length}</b> 段话
          </>
        ) : (
          <>
            已整理 <b key={view.visitFacts.version}>{count}</b> 项
          </>
        )}
        {documents > 0 && (
          <>
            {' '}
            · <b>{documents}</b> 份资料
          </>
        )}
      </span>
      <span className="go">
        {end ? '看一下，交给医生' : '查看'}
        <ChevronRight size={14} />
      </span>
    </button>
  )
}

export function Review({
  view,
  close,
  submit,
  reply,
  text,
  upload,
  documents,
  busy,
}: {
  view: Task
  close: () => void
  submit: () => void
  reply: (value: string) => void
  text: string
  upload: () => void
  documents: ReactNode
  busy: boolean
}) {
  const [row, select] = useState<Row>()
  const [warn, setWarn] = useState(false)
  const { raw, main, questions, clues, more, count } = summary(view)
  const showRawOnly = raw && count === 0
  const section = (title: string, rows: Row[]) =>
    rows.length > 0 && (
      <div className="sec">
        <h3>{title}</h3>
        <div className="list">
          {rows.map((item, i) => (
            <button key={i} className="item" onClick={() => select(item)}>
              <span className="txt">
                {item.text}
                {item.edited && (
                  <span className="edited">
                    <Undo size={14} />
                    已改
                  </span>
                )}
              </span>
              <ChevronRight size={16} />
            </button>
          ))}
        </div>
      </div>
    )
  if (row)
    return (
      <Entry
        row={row}
        view={view}
        close={() => select(undefined)}
        save={(value) => reply('更正“' + row.text + '”为“' + value + '”')}
      />
    )
  const footer = !view.receipt && (
    <>
      {warn ? (
        <div className="unsent">
          <div className="t">还有一句没发送</div>
          <div className="q">“{text}”</div>
          <div className="actions">
            <button className="btn accent" onClick={() => reply(text)}>
              发送后再交
            </button>
            <button className="btn ghost" disabled={busy} onClick={submit}>
              不发了
            </button>
          </div>
        </div>
      ) : (
        recipient(view) && <div className="who-sees">交给 {recipient(view)}</div>
      )}
      <button
        className="btn primary block"
        disabled={warn || busy}
        data-agent-confirm=""
        onClick={() => (text.trim() ? setWarn(true) : submit())}
      >
        交给医生
      </button>
    </>
  )
  return (
    <Sheet title={showRawOnly ? '您提供的内容' : '整理的情况'} close={close} full footer={footer}>
      {showRawOnly ? (
        <>
          <div className="sec">
            <h3>您说的话</h3>
            <div className="list">
              {view.messages.map((m) => (
                <div key={m.sessionId + m.turn} className="item quote">
                  <span className="tm">{time(m.at)}</span>
                  <span className="txt">{m.text}</span>
                </div>
              ))}
            </div>
          </div>
          {documents && (
            <div className="sec">
              <h3>资料</h3>
              {documents}
            </div>
          )}
        </>
      ) : (
        <>
          {section(
            view.speakingFor && view.speakingFor !== 'self'
              ? (view.speakingFor === 'relative' ? '患者的情况' : '您' + people[view.speakingFor] + '的情况')
              : '主要情况',
            main,
          )}
          {section('想问医生', questions)}
          {(documents || clues.length > 0) && (
            <div className="sec">
              <h3>资料</h3>
              {documents}
              {clues.length > 0 && <div className="list">
                {clues.map(({ title }, i) => (
                  <button className="item" key={i} disabled={!!view.receipt} onClick={upload}>
                    <span className="txt">
                      {title}
                      <span className="sub">还没上传</span>
                    </span>
                    {!view.receipt && '上传'}
                  </button>
                ))}
              </div>}
            </div>
          )}
          {section(view.receipt ? '未问及' : '还可以补充', more)}
        </>
      )}
      {view.unorganizedMessages && view.unorganizedMessages.length > 0 && (
        <div className="sec">
          <h3>接诊时未整理的原话</h3>
          <div className="list">
            {view.unorganizedMessages.map((item) => (
              <div key={item.utteranceId} className="item quote">
                <span className="tm">{time(item.at)}</span>
                <span className="txt">{item.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {view.supplements && view.supplements.length > 0 && (
        <div className="sec">
          <h3>交接后补充</h3>
          <div className="list">
            {view.supplements.map((item) => (
              <div key={item.supplementId} className="item quote">
                <span className="tm">{time(item.at)}</span>
                <span className="txt">
                  {item.text}
                  <span className="sub">{item.author === 'family' ? '家属补充' : '本人补充'}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Sheet>
  )
}
