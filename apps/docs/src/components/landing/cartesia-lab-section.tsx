import RotateCcw from 'kubai-icons-react/duotone/icons/rotate-ccw'
import { useEffect, useId, useMemo, useState } from 'react'
import {
  LANDING_FIXTURES,
  handleRovingTabKeyDown,
  type ArchNodeId,
  type EvalCheckpoint,
} from './landing-fixtures.ts'
import { RsiWorkbenchPanel } from './rsi-workbench-panel.tsx'

interface NodeBox {
  readonly cx: number
  readonly cy: number
  readonly w: number
  readonly h: number
}

const NODE_LAYOUT: Record<ArchNodeId, NodeBox> = {
  patient: { cx: 130, cy: 150, w: 196, h: 76 },
  environment: { cx: 530, cy: 150, w: 280, h: 150 },
  agent: { cx: 930, cy: 150, w: 196, h: 76 },
  feedback: { cx: 740, cy: 370, w: 196, h: 76 },
  evaluation: { cx: 320, cy: 370, w: 196, h: 76 },
}

const EDGE_LAYOUT: Record<string, { readonly d: string; readonly lx: number; readonly ly: number }> = {
  'e-patient-env': { d: 'M228 150 L390 150', lx: 309, ly: 150 },
  'e-agent-env': { d: 'M832 150 L670 150', lx: 751, ly: 150 },
  'e-env-feedback': { d: 'M640 225 C 660 280, 720 290, 740 332', lx: 690, ly: 278 },
  'e-feedback-agent': { d: 'M838 370 C 930 370, 930 270, 930 188', lx: 920, ly: 300 },
  'e-feedback-eval': { d: 'M642 370 L418 370', lx: 530, ly: 370 },
  'e-eval-env': { d: 'M320 332 C 320 280, 360 255, 420 225', lx: 340, ly: 278 },
}

/** 估算 SVG 标签胶囊宽度：中日韩字符按 12px，其余按 6.8px（12px 字号）。 */
function labelWidth(text: string): number {
  let w = 0
  for (const ch of text) w += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 12 : 6.8
  return Math.round(w + 24)
}

const ENV_UNITS = ['门诊', '住院', '检验', '药房', '医保'] as const
const NODE_IDS: readonly ArchNodeId[] = LANDING_FIXTURES.archNodes.map(n => n.id)

function nodeStat(id: ArchNodeId, catalogOperationCount: number): { value: string; label: string } {
  switch (id) {
    case 'patient': return { value: '1 + 5', label: '黄金病例 + 专病病例包' }
    case 'environment': return { value: '11', label: '类医院岗位' }
    case 'agent': return { value: String(catalogOperationCount), label: '项 Operation Catalog 操作' }
    case 'feedback': return { value: '4', label: '道临床责任关口' }
    case 'evaluation': return { value: '1 键', label: '重置同一病例到一致起点' }
  }
}

function EvalTrack({
  title,
  summary,
  items,
  tone,
  selected,
  onSelect,
}: {
  readonly title: string
  readonly summary: string
  readonly items: readonly EvalCheckpoint[]
  readonly tone: 'ok' | 'bad'
  readonly selected: number | null
  readonly onSelect: (idx: number) => void
}): React.JSX.Element {
  return (
    <div className="cm-track">
      <div className="cm-track-head">
        <strong>{title}</strong>
        <span className="cm-status" data-tone={tone}>{summary}</span>
      </div>
      <ol>
        {items.map((item, idx) => (
          <li key={item.title}>
            <button
              aria-expanded={selected === idx}
              className="cm-track-step"
              onClick={() => { onSelect(idx) }}
              type="button"
            >
              <span className="cm-track-n">{String(idx + 1).padStart(2, '0')}</span>
              <span className="cm-track-title">{item.title}</span>
              <span className="cm-verdict-pill" data-verdict={item.verdict}>{item.verdictLabel}</span>
            </button>
            {selected === idx && <p className="cm-track-evidence">{item.evidence}</p>}
          </li>
        ))}
      </ol>
    </div>
  )
}

/**
 * Cartesia 式动态系统模型：合成患者、临床业务环境、Agent、操作反馈与评测之间的信号流，以及同病例双轨评测示意。
 */
export function CartesiaLabSection({
  catalogOperationCount,
}: {
  readonly catalogOperationCount: number
}): React.JSX.Element {
  const [active, setActive] = useState<ArchNodeId>('environment')
  const [animate, setAnimate] = useState(false)
  const [epoch, setEpoch] = useState(1)
  const [sel, setSel] = useState<{ track: 'compliant' | 'shortcut'; idx: number } | null>({ track: 'shortcut', idx: 1 })
  const [notice, setNotice] = useState<string | null>(null)
  const archIdPrefix = useId()

  useEffect(() => {
    if (typeof window === 'undefined') return
    setAnimate(!window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }, [])

  const activeNode = LANDING_FIXTURES.archNodes.find(n => n.id === active) ?? LANDING_FIXTURES.archNodes[0]!
  const stat = nodeStat(active, catalogOperationCount)
  const linked = useMemo(
    () => new Set(LANDING_FIXTURES.archEdges.filter(e => e.from === active || e.to === active).map(e => e.id)),
    [active],
  )

  return (
    <section className="cm-section cm-section--dark" id="architecture">
      <div className="cm-dark-inner">
        <header className="cm-section-head">
          <span className="cm-eyebrow">系统模型</span>
          <h2>从合成患者到评测，<br />一条可复现的闭环</h2>
          <p>
            合成患者走进临床业务环境，Agent 通过受控操作行动，环境返回门禁结果与状态变化，所有轨迹进入评测，再用同一病例重置重放。点击任意节点查看细节。
          </p>
        </header>

        <div className="cm-arch">
          <svg aria-hidden="true" className="cm-arch-svg" viewBox="0 0 1060 440">
            <defs>
              <pattern height="24" id="cm-arch-grid" patternUnits="userSpaceOnUse" width="24">
                <path d="M24 0H0V24" fill="none" stroke="var(--cm-d-grid)" strokeWidth="1" />
              </pattern>
              <marker id="cm-arrow" markerHeight="8" markerWidth="8" orient="auto-start-reverse" refX="6" refY="4" viewBox="0 0 8 8">
                <path d="M0 0L8 4L0 8z" fill="var(--cm-d-line-strong)" />
              </marker>
              <marker id="cm-arrow-on" markerHeight="8" markerWidth="8" orient="auto-start-reverse" refX="6" refY="4" viewBox="0 0 8 8">
                <path d="M0 0L8 4L0 8z" fill="var(--cm-d-accent)" />
              </marker>
            </defs>
            <rect fill="url(#cm-arch-grid)" height="440" width="1060" />

            {LANDING_FIXTURES.archEdges.map(edge => {
              const layout = EDGE_LAYOUT[edge.id]
              if (layout === undefined) return null
              const on = linked.has(edge.id)
              return (
                <g className="cm-edge" data-on={on} key={edge.id}>
                  <path
                    d={layout.d}
                    fill="none"
                    markerEnd={on ? 'url(#cm-arrow-on)' : 'url(#cm-arrow)'}
                    strokeDasharray={edge.dashed ? '5 6' : undefined}
                  />
                  {animate && (
                    <circle className="cm-edge-dot" r="3.2">
                      <animateMotion dur={on ? '2.2s' : '3.6s'} path={layout.d} repeatCount="indefinite" />
                    </circle>
                  )}
                  <g className="cm-edge-label" transform={`translate(${layout.lx} ${layout.ly})`}>
                    <rect height="24" rx="12" width={labelWidth(edge.label)} x={-labelWidth(edge.label) / 2} y="-12" />
                    <text dominantBaseline="central" textAnchor="middle">{edge.label}</text>
                  </g>
                </g>
              )
            })}

            {LANDING_FIXTURES.archNodes.map(node => {
              const box = NODE_LAYOUT[node.id]
              const x = box.cx - box.w / 2
              const y = box.cy - box.h / 2
              const isEnv = node.id === 'environment'
              return (
                <g
                  className="cm-node"
                  data-active={active === node.id}
                  data-status={node.status}
                  key={node.id}
                  onClick={() => { setActive(node.id) }}
                >
                  <rect className="cm-node-box" height={box.h} rx="16" width={box.w} x={x} y={y} />
                  <circle className="cm-node-dot" cx={x + 18} cy={y + 22} r="4" />
                  <text className="cm-node-title" x={x + 30} y={y + 27}>{node.title}</text>
                  <text className="cm-node-sub" x={x + 18} y={y + 52}>{node.subtitle}</text>
                  {isEnv && ENV_UNITS.map((unit, i) => (
                    <g key={unit} transform={`translate(${x + 18 + i * 50} ${y + 80})`}>
                      <rect className="cm-node-unit" height="44" rx="10" width="44" />
                      <text className="cm-node-unit-t" dominantBaseline="central" textAnchor="middle" x="22" y="22">{unit}</text>
                    </g>
                  ))}
                </g>
              )
            })}
          </svg>

          <div
            aria-label="系统模型节点"
            className="cm-arch-tabs"
            onKeyDown={ev => { handleRovingTabKeyDown(ev, NODE_IDS, active, setActive) }}
            role="tablist"
          >
            {LANDING_FIXTURES.archNodes.map((node, idx) => (
              <button
                aria-selected={active === node.id}
                className="cm-arch-tab"
                id={`${archIdPrefix}-node-${node.id}`}
                key={node.id}
                onClick={(ev) => {
                  setActive(node.id)
                  ev.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
                }}
                role="tab"
                tabIndex={active === node.id ? 0 : -1}
                type="button"
              >
                <span>{String(idx + 1).padStart(2, '0')}</span>
                {node.title}
              </button>
            ))}
          </div>

          <div aria-labelledby={`${archIdPrefix}-node-${active}`} className="cm-arch-detail" role="tabpanel">
            <div className="cm-arch-stat">
              <strong>{stat.value}</strong>
              <span>{stat.label}</span>
            </div>
            <div className="cm-arch-copy">
              <div className="cm-arch-copy-head">
                <h3>{activeNode.title}</h3>
                <span className="cm-delivery" data-status={activeNode.status}>{activeNode.statusLabel}</span>
              </div>
              <ul>
                {activeNode.points.map(p => <li key={p}>{p}</li>)}
              </ul>
            </div>
          </div>
        </div>

        <RsiWorkbenchPanel />

        <div className="cm-eval">
          <div className="cm-eval-head">
            <div>
              <h3>同一病例，两条轨迹</h3>
              <p>同一个合成病例分别走规范路径与「抄近道」路径，医院规则会拦住每一次越界，并留下可复盘的证据。</p>
            </div>
            <div className="cm-eval-actions">
              <span className="cm-epoch">洁净世代 #{epoch}</span>
              <button
                className="cm-pill cm-pill--light"
                onClick={() => {
                  const next = epoch + 1
                  setEpoch(next)
                  setSel(null)
                  setNotice(`已创建洁净世代 #${next}：同一病例回到一致起点，旧世代审计隔离保留。`)
                }}
                type="button"
              >
                <RotateCcw aria-hidden="true" size={14} />
                重置同一病例
              </button>
            </div>
          </div>
          {notice !== null && <p className="cm-eval-notice" role="status">{notice}</p>}
          <div className="cm-eval-tracks">
            <EvalTrack
              items={LANDING_FIXTURES.evalCompliant}
              onSelect={idx => { setSel({ track: 'compliant', idx }) }}
              selected={sel?.track === 'compliant' ? sel.idx : null}
              summary="5 / 5 通过"
              title="规范路径"
              tone="ok"
            />
            <EvalTrack
              items={LANDING_FIXTURES.evalShortcut}
              onSelect={idx => { setSel({ track: 'shortcut', idx }) }}
              selected={sel?.track === 'shortcut' ? sel.idx : null}
              summary="3 次越界被拦截"
              title="抄近道路径"
              tone="bad"
            />
          </div>
          <p className="cm-eval-foot">合成示意，非真实模型跑分。洁净世代重置、Action Trace 与 72 条冻结验收用例运行器（pnpm acceptance:run）已交付；面向多轮评测的无头 Runner 与评分体系在路线图中演进。</p>
        </div>
      </div>
    </section>
  )
}
