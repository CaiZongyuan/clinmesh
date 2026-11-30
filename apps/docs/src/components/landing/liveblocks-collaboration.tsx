import Lock from 'kubai-icons-react/duotone/icons/lock'
import Pause from 'kubai-icons-react/duotone/icons/pause'
import Play from 'kubai-icons-react/duotone/icons/play'
import StepForward from 'kubai-icons-react/duotone/icons/skip-forward'
import { useEffect, useRef, useState } from 'react'
import {
  LANDING_FIXTURES,
  type LiveActor,
  type LiveActorId,
  type LiveRowKey,
} from './landing-fixtures.ts'

type Pov = 'all' | LiveActorId

const BEAT_MS = 3200
const EVENT_TIMES = ['09:21', '09:24', '09:31', '10:02'] as const

function actorById(id: LiveActorId): LiveActor {
  return LANDING_FIXTURES.liveActors.find(a => a.id === id) ?? LANDING_FIXTURES.liveActors[0]!
}

function Avatar({ actor, size = 'md' }: { readonly actor: LiveActor; readonly size?: 'sm' | 'md' }): React.JSX.Element {
  return (
    <span aria-hidden="true" className={`cm-avatar cm-avatar--${size}`} style={{ background: actor.color }}>
      {actor.initial}
    </span>
  )
}

/**
 * Liveblocks 式多人在场协作：五个岗位的实时光标围绕同一份业务事实移动，任何一方的操作都会改变其他岗位看到的状态。
 */
export function LiveblocksCollaboration(): React.JSX.Element {
  const bodyRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<Partial<Record<LiveRowKey, HTMLDivElement | null>>>({})
  const cursorRefs = useRef<Partial<Record<LiveActorId, HTMLDivElement | null>>>({})

  const [pov, setPov] = useState<Pov>('all')
  const [beatIdx, setBeatIdx] = useState(0)
  const [playing, setPlaying] = useState(true)
  const [reduced, setReduced] = useState(false)

  const anim = useRef({
    playing: true,
    inView: false,
    beatIdx: 0,
    clock: 0,
    lastTs: null as number | null,
    pos: {} as Partial<Record<LiveActorId, [number, number]>>,
  })

  useEffect(() => {
    if (typeof window === 'undefined') return
    const isReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    setReduced(isReduced)
    if (isReduced) {
      anim.current.playing = false
      setPlaying(false)
    }

    const targetFor = (actorId: LiveActorId, idx: number): [number, number] | null => {
      const body = bodyRef.current
      const beat = LANDING_FIXTURES.liveBeats[anim.current.beatIdx] ?? LANDING_FIXTURES.liveBeats[0]!
      const row = rowRefs.current[beat.focus[actorId]]
      if (body === null || row === null || row === undefined) return null
      const b = body.getBoundingClientRect()
      const r = row.getBoundingClientRect()
      const sameRow = LANDING_FIXTURES.liveActors.filter(a => beat.focus[a.id] === beat.focus[actorId])
      const slot = sameRow.findIndex(a => a.id === actorId)
      const x = r.left - b.left + r.width * (0.58 + slot * 0.13 + (idx % 2) * 0.02)
      const y = r.top - b.top + r.height * (0.55 + slot * 0.08)
      return [x, y]
    }

    let observer: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== 'undefined' && bodyRef.current !== null) {
      observer = new IntersectionObserver(entries => {
        anim.current.inView = entries.some(e => e.isIntersecting)
      })
      observer.observe(bodyRef.current)
    } else {
      anim.current.inView = true
    }

    let rafId = 0
    const tick = (now: number): void => {
      const st = anim.current
      if (st.lastTs === null) st.lastTs = now
      const dt = Math.max(0, Math.min(0.1, (now - st.lastTs) / 1000))
      st.lastTs = now

      if (st.playing && st.inView) {
        st.clock += dt * 1000
        if (st.clock >= BEAT_MS) {
          st.clock = 0
          st.beatIdx = (st.beatIdx + 1) % LANDING_FIXTURES.liveBeats.length
          setBeatIdx(st.beatIdx)
        }
      }

      const k = isReduced ? 1 : 1 - Math.exp(-dt * 5)
      LANDING_FIXTURES.liveActors.forEach((actor, idx) => {
        const target = targetFor(actor.id, idx)
        const el = cursorRefs.current[actor.id]
        if (target === null || el === null || el === undefined) return
        const cur = st.pos[actor.id] ?? [target[0], target[1]]
        cur[0] += (target[0] - cur[0]) * k
        cur[1] += (target[1] - cur[1]) * k
        st.pos[actor.id] = cur
        const t = now / 1000
        const wx = isReduced ? 0 : Math.sin(t * 1.3 + idx * 1.9) * 5
        const wy = isReduced ? 0 : Math.cos(t * 1.1 + idx * 2.3) * 3
        el.style.transform = `translate3d(${(cur[0] + wx).toFixed(1)}px, ${(cur[1] + wy).toFixed(1)}px, 0)`
        el.style.opacity = '1'
      })

      rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)
    return () => {
      window.cancelAnimationFrame(rafId)
      observer?.disconnect()
    }
  }, [])

  const goToBeat = (idx: number): void => {
    anim.current.beatIdx = idx
    anim.current.clock = 0
    setBeatIdx(idx)
  }

  const togglePlay = (): void => {
    if (reduced) {
      goToBeat((anim.current.beatIdx + 1) % LANDING_FIXTURES.liveBeats.length)
      return
    }
    const next = !anim.current.playing
    anim.current.playing = next
    setPlaying(next)
  }

  const beat = LANDING_FIXTURES.liveBeats[beatIdx] ?? LANDING_FIXTURES.liveBeats[0]!
  const changed = new Set(beat.changed)
  const events = LANDING_FIXTURES.liveBeats.slice(0, beatIdx + 1).map((b, i) => ({ ...b.event, time: EVENT_TIMES[i] ?? '' })).reverse()

  return (
    <section className="cm-section" id="collaboration">
      <header className="cm-section-head">
        <span className="cm-eyebrow">多岗位实时协作</span>
        <h2>一座医院，五个岗位，<br />同一份事实</h2>
        <p>
          医生、护士、收费员、药师与 Agent 同时在线。任何一方的操作，都会立刻改变其他岗位看到的状态——就像真实医院里一张单子在科室间流转。
        </p>
      </header>

      <div className="cm-window">
        <div className="cm-window-bar">
          <span aria-hidden="true" className="cm-window-dots"><i /><i /><i /></span>
          <span className="cm-window-url">clinmesh.local / 门诊 / GH-20261129-0018</span>
          <div className="cm-window-presence">
            <span aria-hidden="true" className="cm-presence-stack">
              {LANDING_FIXTURES.liveActors.map(actor => <Avatar actor={actor} key={actor.id} size="sm" />)}
            </span>
            <span className="cm-presence-count">5 人在线</span>
          </div>
        </div>

        <div className="cm-live-pov">
          <span className="cm-live-pov-k">查看视角</span>
          <div aria-label="切换岗位视角" className="cm-live-pov-list" role="group">
            <button aria-pressed={pov === 'all'} className="cm-chip-btn" onClick={() => { setPov('all') }} type="button">
              全院视角
            </button>
            {LANDING_FIXTURES.liveActors.map(actor => (
              <button
                aria-pressed={pov === actor.id}
                className="cm-chip-btn"
                key={actor.id}
                onClick={() => { setPov(actor.id) }}
                type="button"
              >
                <i aria-hidden="true" style={{ background: actor.color }} />
                {`${actor.name} · ${actor.role}`}
              </button>
            ))}
          </div>
        </div>

        <div className="cm-live-body" ref={bodyRef}>
          <div className="cm-live-main">
            <div className="cm-live-patient">
              <span aria-hidden="true" className="cm-orb cm-orb--patient" />
              <div>
                <strong>林建国（合成样例）</strong>
                <span>男 · 58 岁 · 胸闷 2 小时 · 三级急症</span>
              </div>
              <span className="cm-tag cm-tag--bad">青霉素过敏</span>
            </div>
            <div className="cm-live-table" role="table" aria-label="共享就诊状态">
              {LANDING_FIXTURES.liveRows.map(row => {
                const owner = actorById(row.owner)
                const value = beat.values[row.key]
                const readOnly = pov !== 'all' && pov !== row.owner && !(pov === 'assistant' && row.owner === 'doctor')
                return (
                  <div
                    className="cm-live-row"
                    data-changed={changed.has(row.key)}
                    data-readonly={readOnly}
                    key={`${row.key}-${beatIdx}`}
                    ref={el => { rowRefs.current[row.key] = el }}
                    role="row"
                  >
                    <span className="cm-live-label" role="cell">{row.label}</span>
                    <span className="cm-live-owner" role="cell">
                      <Avatar actor={owner} size="sm" />
                      {owner.role}
                    </span>
                    <span className="cm-live-value" role="cell">
                      {readOnly && <Lock aria-label="只读" size={12} />}
                      <span className="cm-status" data-tone={value.tone}>{value.text}</span>
                    </span>
                  </div>
                )
              })}
            </div>
          </div>

          <aside aria-label="实时活动" className="cm-live-feed">
            <span className="cm-live-feed-k">实时活动</span>
            <ol>
              {events.map(ev => {
                const actor = actorById(ev.actor)
                return (
                  <li key={`${ev.actor}-${ev.time}`}>
                    <Avatar actor={actor} size="sm" />
                    <div>
                      <p><b>{actor.name}</b> {ev.text}</p>
                      <span>{ev.time}</span>
                    </div>
                  </li>
                )
              })}
            </ol>
          </aside>

          <div aria-hidden="true" className="cm-cursor-layer">
            {LANDING_FIXTURES.liveActors.map(actor => (
              <div className="cm-cursor" key={actor.id} ref={el => { cursorRefs.current[actor.id] = el }}>
                <svg fill="none" height="18" viewBox="0 0 16 18" width="16">
                  <path d="M1.5 1.5l4.8 14.2 2.3-5.3 5.6-2.2L1.5 1.5z" fill={actor.color} stroke="#fff" strokeLinejoin="round" strokeWidth="1.4" />
                </svg>
                <span style={{ background: actor.color }}>{actor.role === 'Agent' ? actor.name : `${actor.name} · ${actor.role}`}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="cm-window-foot">
          <button aria-label={reduced ? '下一步' : playing ? '暂停' : '播放'} className="cm-icon-btn" onClick={togglePlay} type="button">
            {reduced ? <StepForward size={15} /> : playing ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <div aria-label="协作进度" className="cm-beats" role="group">
            {LANDING_FIXTURES.liveBeats.map((b, i) => (
              <button
                aria-current={i === beatIdx ? 'step' : undefined}
                aria-label={b.label}
                className="cm-beat"
                data-done={i < beatIdx}
                key={b.label}
                onClick={() => { goToBeat(i) }}
                type="button"
              >
                <i />
              </button>
            ))}
          </div>
          <span className="cm-beat-label">{beat.label}</span>
        </div>
      </div>

      <div className="cm-feature-row">
        <div>
          <strong>岗位权限隔离</strong>
          <p>每个岗位只能写自己负责的业务；切换视角可以看到其余部分变为只读。</p>
        </div>
        <div>
          <strong>共享同一份事实</strong>
          <p>所有界面和 Agent 读取同一个医院内核，不存在各自维护的副本状态。</p>
        </div>
        <div>
          <strong>Agent 与人同等受审计</strong>
          <p>Agent 的每次起草、调用与被拒绝，都和人类操作一样进入审计轨迹。</p>
        </div>
      </div>
    </section>
  )
}
