import { Check, FileSearch, Lock, MessagesSquare, PenLine, Play, RotateCcw, ShieldAlert, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  LANDING_FIXTURES,
  handleRovingTabKeyDown,
  type HeroStep,
  type HeroTaskId,
} from './landing-fixtures.ts'

type Phase = 'idle' | 'running' | 'gate' | 'approved' | 'rejected'

const STEP_INTERVAL_MS = 720
const TASK_IDS: readonly HeroTaskId[] = LANDING_FIXTURES.heroTasks.map(t => t.id)

const STEP_ICON: Record<HeroStep['kind'], typeof FileSearch> = {
  read: FileSearch,
  tool: MessagesSquare,
  write: PenLine,
  check: ShieldAlert,
}

const STEP_VERB: Record<HeroStep['kind'], string> = {
  read: '读取',
  tool: '工具',
  write: '写入草稿',
  check: '门禁',
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * ElevenLabs 式「即点即用」医疗 Agent 任务试玩：选择任务 → 运行 → 观察 Agent 在医院中的每一步 → 由访客扮演医生原位拍板。
 * 全部为确定性合成剧本，浏览器本地运行，零后端与模型调用。
 */
export function HeroAgentDemo(): React.JSX.Element {
  const [taskId, setTaskId] = useState<HeroTaskId>('order')
  const [phase, setPhase] = useState<Phase>('idle')
  const [visibleSteps, setVisibleSteps] = useState(0)
  const timersRef = useRef<number[]>([])

  const task = useMemo(
    () => LANDING_FIXTURES.heroTasks.find(t => t.id === taskId) ?? LANDING_FIXTURES.heroTasks[0]!,
    [taskId],
  )

  const clearTimers = (): void => {
    timersRef.current.forEach(id => { window.clearTimeout(id) })
    timersRef.current = []
  }

  useEffect(() => () => { clearTimers() }, [])

  const run = (): void => {
    clearTimers()
    if (prefersReducedMotion()) {
      setVisibleSteps(task.steps.length)
      setPhase('gate')
      return
    }
    setVisibleSteps(0)
    setPhase('running')
    task.steps.forEach((_, idx) => {
      timersRef.current.push(window.setTimeout(() => { setVisibleSteps(idx + 1) }, STEP_INTERVAL_MS * (idx + 0.4)))
    })
    timersRef.current.push(window.setTimeout(() => { setPhase('gate') }, STEP_INTERVAL_MS * (task.steps.length + 0.5)))
  }

  const selectTask = (next: HeroTaskId): void => {
    clearTimers()
    setTaskId(next)
    setPhase('idle')
    setVisibleSteps(0)
  }

  const decided = phase === 'approved' || phase === 'rejected'
  const outcomes = phase === 'approved' ? task.approved : task.rejected

  return (
    <div className="cm-demo" id="try">
      <div
        aria-label="选择一个医疗 Agent 任务"
        className="cm-demo-tabs"
        onKeyDown={ev => { handleRovingTabKeyDown(ev, TASK_IDS, taskId, selectTask) }}
        role="tablist"
      >
        {LANDING_FIXTURES.heroTasks.map(item => (
          <button
            aria-selected={taskId === item.id}
            className="cm-demo-tab"
            key={item.id}
            onClick={() => { selectTask(item.id) }}
            role="tab"
            tabIndex={taskId === item.id ? 0 : -1}
            type="button"
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="cm-demo-card" data-phase={phase}>
        <div className="cm-demo-input">
          <span className="cm-demo-label">任务指令</span>
          <p className="cm-demo-prompt">{task.prompt}</p>
          <div className="cm-demo-context">
            <span className="cm-ctx-chip">
              <span aria-hidden="true" className="cm-orb cm-orb--patient" />
              林建国 · 男 · 58 岁
            </span>
            <span className="cm-ctx-chip cm-ctx-chip--bad">青霉素过敏</span>
            <span className="cm-ctx-chip">合成病例 GH-0018</span>
          </div>
          <div className="cm-demo-bar">
            <span className="cm-agent-chip">
              <span aria-hidden="true" className="cm-orb cm-orb--agent" />
              <span>
                <b>{task.agentRole}</b>
                <small>Agent</small>
              </span>
            </span>
            {phase === 'idle' ? (
              <button className="cm-run-btn" onClick={run} type="button">
                <Play aria-hidden="true" fill="currentColor" size={15} strokeWidth={0} />
                运行任务
              </button>
            ) : (
              <button className="cm-run-btn cm-run-btn--ghost" onClick={run} type="button">
                <RotateCcw aria-hidden="true" size={15} />
                重新运行
              </button>
            )}
          </div>
        </div>

        <div aria-live="polite" className="cm-demo-trace">
          {phase === 'idle' ? (
            <div className="cm-trace-empty">
              <span aria-hidden="true" className="cm-orb cm-orb--agent cm-orb--xl" />
              <p>点击「运行任务」，观察 Agent 在医院里的每一步操作</p>
              <span>读档 · 调用工具 · 写入草稿 · 触发门禁 · 等你拍板</span>
            </div>
          ) : (
            <>
              <div className="cm-trace-head">
                <span>运行轨迹</span>
                <span className="cm-trace-status" data-phase={phase}>
                  <i aria-hidden="true" />
                  {phase === 'running' ? '运行中' : phase === 'gate' ? '等待医生' : phase === 'approved' ? '已完成' : '已驳回'}
                </span>
              </div>
              <ol className="cm-trace-list">
                {task.steps.slice(0, visibleSteps).map((step, idx) => {
                  const Icon = STEP_ICON[step.kind]
                  return (
                    <li className="cm-trace-step" data-tone={step.tone} key={`${task.id}-${step.title}`}>
                      <span aria-hidden="true" className="cm-trace-icon">
                        <Icon size={14} />
                      </span>
                      <div>
                        <div className="cm-trace-title">
                          <span className="cm-trace-verb">{STEP_VERB[step.kind]}</span>
                          {step.title}
                          <span className="cm-trace-time">{`+${((idx + 1) * 0.7).toFixed(1)}s`}</span>
                        </div>
                        <p>{step.detail}</p>
                      </div>
                    </li>
                  )
                })}
              </ol>

              {phase === 'gate' && (
                <div className="cm-gate">
                  <div className="cm-gate-head">
                    <Lock aria-hidden="true" size={14} />
                    <strong>{task.gate.title}</strong>
                  </div>
                  <p>{task.gate.detail}</p>
                  <div className="cm-gate-actions">
                    <button className="cm-pill cm-pill--dark" onClick={() => { setPhase('approved') }} type="button">
                      <Check aria-hidden="true" size={14} />
                      {task.gate.approveLabel}
                    </button>
                    <button className="cm-pill" onClick={() => { setPhase('rejected') }} type="button">
                      <X aria-hidden="true" size={14} />
                      {task.gate.rejectLabel}
                    </button>
                    <span className="cm-gate-note">你正在扮演负责医生 · Agent 无权自行批准</span>
                  </div>
                </div>
              )}

              {decided && (
                <div className="cm-outcome">
                  <div className="cm-outcome-grid">
                    {outcomes.map(item => (
                      <div className="cm-outcome-tile" data-tone={item.tone} key={item.role}>
                        <span>{item.role}</span>
                        <strong>{item.text}</strong>
                      </div>
                    ))}
                  </div>
                  <div className="cm-verdict" data-phase={phase}>
                    <span className="cm-verdict-k">评测</span>
                    {phase === 'approved' ? task.approvedVerdict : task.rejectedVerdict}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <p className="cm-demo-foot">100% 合成数据 · 在浏览器本地运行，不调用任何后端或大模型</p>
    </div>
  )
}
