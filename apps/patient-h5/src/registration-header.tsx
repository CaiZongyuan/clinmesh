import { Bell, DoorOpen, ChevronDown, Check, User, Users } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { people, type Task } from './task.ts'

export function recipient(view: Task) {
  return [view.registration?.room, view.waiting?.doctor].filter(Boolean).join(' · ') || view.registration?.department
}

export function Registration({
  view,
  compact,
  family,
  change,
  headerActions,
}: {
  view: Task
  compact: boolean
  family: boolean
  change: (family: boolean) => void
  headerActions?: ReactNode
}) {
  const [toggle, setToggle] = useState(false)
  const [menu, setMenu] = useState(false)
  const { registration: reg, waiting, speakingFor } = view
  const ticket = waiting?.ticketNumber
  // 门诊号末段是当日挂号流水。恢复库的编号在日期前另带一段 R + UUID。
  const serial = ticket?.match(/^CM-OP-(?:R[\da-f-]{36}-)?\d{8}-(\d{6,})$/i)?.[1]
  const number = serial ? serial.replace(/^0+(?=\d{3})/, '') : ticket
  const count = waiting?.aheadCount
  const received = waiting?.phase === 'received' || view.receipt?.method === 'reception'
  const called = waiting?.phase === 'called'
  const tone = received ? 'done' : called ? 'called' : count === 0 ? 'soon' : ''
  const label = received
    ? '医生已接诊'
    : called
      ? '已叫号'
      : count === undefined
        ? '暂无排队信息'
        : count === 0
          ? '即将叫号'
          : '等待叫号'
  const ahead = !tone && count !== undefined ? '前面 ' + count + ' 人' : undefined
  const primary = received ? label : called && reg?.room ? '请进 ' + reg.room : tone ? label : number ? number + ' 号' : undefined
  const detail = received
    ? recipient(view)
    : called
      ? number && number + ' 号'
      : tone === 'soon'
        ? reg?.room && '请到 ' + reg.room + '门口'
        : [ahead ?? label, reg?.room].filter(Boolean).join(' · ')
  const folded = compact !== toggle
  return (
    <>
      <div className="appbar">
        <div className="where">
          <div className="hosp">{reg?.hospital}</div>
          <div className="dept">{reg?.department}</div>
        </div>
        <div className="appbar-actions">
          {headerActions}
          <button
            className={family ? 'who proxy' : 'who'}
            disabled={!!view.receipt}
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            {family ? (speakingFor && speakingFor !== 'self' ? '代填 · ' + people[speakingFor] : '帮家人填写') : '本人'}
            <ChevronDown size={14} />
          </button>
        </div>
      </div>
      {menu && !view.receipt && (
        <>
          <button className="scrim clear" aria-label="关闭" onClick={() => setMenu(false)} />
          <div className="menu" role="menu">
            {[false, true].map((proxy) => (
              <button
                role="menuitemradio"
                key={String(proxy)}
                aria-checked={proxy === family}
                onClick={() => {
                  change(proxy)
                  setMenu(false)
                }}
              >
                {proxy ? <Users /> : <User />}
                {proxy ? '帮家人填写' : '本人填写'}
                {proxy === family && <Check className="ck" />}
              </button>
            ))}
          </div>
        </>
      )}
      {reg && (
        <button
          aria-label="本次挂号"
          aria-expanded={!folded}
          onClick={() => setToggle(!toggle)}
          className={folded ? 'regbar ' + tone : 'reg'}
        >
          {folded ? (
            <>
              {called ? (
                <DoorOpen size={16} />
              ) : tone === 'soon' ? (
                <Bell size={16} />
              ) : (
                <span className={'dot ' + (received ? 'ok' : 'live')} />
              )}
              {primary && (
                <>
                  <b>{primary}</b>
                  <span className="sep" />
                </>
              )}
              <span className="grow">{detail}</span>
              <ChevronDown size={16} />
            </>
          ) : (
            <>
              <span className="row1">
                <span className="visit">{[reg.slotLabel, waiting?.doctor].filter(Boolean).join(' · ')}</span>
                {number && (
                  <span className="num">
                    {number}
                    <small>号</small>
                  </span>
                )}
              </span>
              <span className="meta">
                {reg.visitDate} {reg.sessionPeriod}
                <br />
                {reg.room}
                {serial && <><br />门诊号 {ticket}</>}
              </span>
              <span className="queue">
                <span className={'dot ' + (tone || 'live')} />
                {label}
                {ahead && <span className="ahead">{ahead}</span>}
              </span>
            </>
          )}
        </button>
      )}
    </>
  )
}
