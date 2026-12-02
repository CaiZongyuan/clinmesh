import Activity from 'kubai-icons-react/icons/activity'
import Calculator from 'kubai-icons-react/icons/calculator'
import FileCheck2 from 'kubai-icons-react/icons/file-check'
import ShieldCheck from 'kubai-icons-react/icons/shield-check'
import Sparkles from 'kubai-icons-react/icons/sparkles'
import { useState } from 'react'

type RsiVersion = 'v1' | 'v4' | 'v7'

interface RsiTaskSpec {
  readonly id: string
  readonly title: string
  readonly subtitle: string
  readonly statusLabel: string
  readonly icon: typeof ShieldCheck
  readonly versionLabel: RsiVersion
  readonly ringPct: number
  readonly compliance: readonly [number, number, number]
  readonly tokensK: readonly [number, number, number]
  readonly latencyS: readonly [number, number, number]
}

const VERSIONS: readonly RsiVersion[] = ['v1', 'v4', 'v7']

const RSI_TASKS: readonly RsiTaskSpec[] = [
  {
    id: 'order-safety',
    title: '门诊安全开单',
    subtitle: '病历签署门禁与过敏红线零突破',
    statusLabel: '复测中',
    icon: ShieldCheck,
    versionLabel: 'v7',
    ringPct: 92,
    compliance: [58.0, 84.5, 97.5],
    tokensK: [148, 92, 63],
    latencyS: [68, 51, 41],
  },
  {
    id: 'drg-audit',
    title: '医保与 DRG 审核',
    subtitle: 'CHS-DRG 3.0 编码与甲乙丙待遇核验',
    statusLabel: '评估中',
    icon: Calculator,
    versionLabel: 'v4',
    ringPct: 76,
    compliance: [52.0, 79.0, 94.0],
    tokensK: [132, 86, 58],
    latencyS: [62, 46, 36],
  },
  {
    id: 'ui-collab',
    title: '临床助手原位协同',
    subtitle: '医生未保存手改保护与精准撤销',
    statusLabel: '改进中',
    icon: Activity,
    versionLabel: 'v7',
    ringPct: 95,
    compliance: [65.0, 88.0, 100.0],
    tokensK: [74, 42, 28],
    latencyS: [31, 23, 18],
  },
  {
    id: 'discharge-qc',
    title: '住院出院质控',
    subtitle: '出院四关口与他汀/双抗指南依从性',
    statusLabel: '下一轮',
    icon: FileCheck2,
    versionLabel: 'v4',
    ringPct: 81,
    compliance: [61.0, 82.0, 95.5],
    tokensK: [156, 101, 69],
    latencyS: [74, 54, 43],
  },
]

function Sparkline({
  title,
  unitLabel,
  values,
  max,
  activeIdx,
  formatValue,
}: {
  readonly title: string
  readonly unitLabel: string
  readonly values: readonly [number, number, number]
  readonly max: number
  readonly activeIdx: number
  readonly formatValue: (v: number) => string
}): React.JSX.Element {
  const W = 216
  const H = 64
  const pad = { l: 10, r: 10, t: 16, b: 18 }
  const xAt = (i: number): number => pad.l + (i / 2) * (W - pad.l - pad.r)
  const yAt = (v: number): number => pad.t + (1 - Math.min(1, Math.max(0, v / max))) * (H - pad.t - pad.b)
  const points = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ')
  const activeVal = values[activeIdx] ?? values[0]
  const ax = xAt(activeIdx)
  const ay = yAt(activeVal)

  return (
    <div className="cm-rsi-chart">
      <div className="cm-rsi-chart-head">
        <strong>{title}</strong>
        <span>{unitLabel}</span>
      </div>
      <div className="cm-rsi-chart-body">
        <span className="cm-rsi-chart-val">{formatValue(activeVal)}</span>
        <svg aria-label={`${title}演进示意：v1 ${formatValue(values[0])}，v4 ${formatValue(values[1])}，v7 ${formatValue(values[2])}`} role="img" viewBox={`0 0 ${W} ${H}`}>
          <line className="cm-rsi-gridline" x1={pad.l} x2={W - pad.r} y1={pad.t} y2={pad.t} />
          <line className="cm-rsi-gridline" x1={pad.l} x2={W - pad.r} y1={(pad.t + H - pad.b) / 2} y2={(pad.t + H - pad.b) / 2} />
          <line className="cm-rsi-gridline" x1={pad.l} x2={W - pad.r} y1={H - pad.b} y2={H - pad.b} />
          <path className="cm-rsi-line" d={points} fill="none" />
          {values.map((v, i) => (
            <g key={VERSIONS[i]}>
              <circle
                className={i === activeIdx ? 'cm-rsi-pt cm-rsi-pt--active' : 'cm-rsi-pt'}
                cx={xAt(i)}
                cy={yAt(v)}
                r={i === activeIdx ? 4.2 : 2.6}
              />
              <text
                className="cm-rsi-axis"
                textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}
                x={xAt(i)}
                y={H - 3}
              >
                {VERSIONS[i]}
              </text>
            </g>
          ))}
          <circle className="cm-rsi-halo" cx={ax} cy={ay} r="8" />
        </svg>
      </div>
    </div>
  )
}

/**
 * PenguinHarness「任意 Agent 的自进化」风格 RSI 工作台面板，嵌入 Cartesia 深色系统模型区。
 * 严格遵循 ClinMesh 交付边界：显式区分已交付底座（洁净世代重置 + Action Trace + 48 次基准）
 * 与规划演进方向（自动化多轮自进化 Runner，Issue #553），所有趋势曲线明确标注为合成示意。
 */
export function RsiWorkbenchPanel(): React.JSX.Element {
  const [selectedTaskId, setSelectedTaskId] = useState<string>('order-safety')
  const [versionIdx, setVersionIdx] = useState<number>(2)

  const activeTask = RSI_TASKS.find(t => t.id === selectedTaskId) ?? RSI_TASKS[0]!

  return (
    <div className="cm-rsi" id="rsi-workbench">
      <div className="cm-rsi-head">
        <div className="cm-rsi-head-copy">
          <div className="cm-rsi-head-title">
            <Sparkles aria-hidden="true" size={16} />
            <h3>医疗 Agent 持续自进化（RSI）闭环示意</h3>
            <span className="cm-delivery" data-status="planned">底座已交付 · RSI 演进中</span>
          </div>
          <p>
            基于同一洁净病例与确定性临床门禁，Optimizer 依据 Action Trace 持续迭代提示词与岗位 Skill，经并行 Evaluator 复测后仅保留合规率更高的快照。
          </p>
        </div>
        <div aria-label="切换进化版本快照" className="cm-rsi-versions" role="group">
          {VERSIONS.map((ver, idx) => (
            <button
              aria-pressed={versionIdx === idx}
              className="cm-rsi-ver-btn"
              key={ver}
              onClick={() => { setVersionIdx(idx) }}
              type="button"
            >
              {ver}
            </button>
          ))}
        </div>
      </div>

      <div className="cm-rsi-body">
        <div className="cm-rsi-left">
          <div className="cm-rsi-loop">
            <div className="cm-rsi-actor cm-rsi-actor--opt">
              <strong>Optimizer</strong>
              <span>改写提示词、Skill 与临床宏</span>
            </div>
            <div aria-hidden="true" className="cm-rsi-arrows">
              <span>并行派发 →</span>
              <span>← 评分与 Action Trace</span>
            </div>
            <div className="cm-rsi-actor cm-rsi-actor--eval">
              <strong>Evaluator × N</strong>
              <span>洁净世代并行重放与硬门禁打分</span>
            </div>
          </div>

          <div aria-label="选择自进化临床任务" className="cm-rsi-rings" role="group">
            {RSI_TASKS.map((task) => {
              const Icon = task.icon
              const isSelected = task.id === activeTask.id
              const dash = `${(task.ringPct / 100) * 176} 176`
              return (
                <button
                  aria-pressed={isSelected}
                  className="cm-rsi-ring-card"
                  key={task.id}
                  onClick={() => { setSelectedTaskId(task.id) }}
                  type="button"
                >
                  <div className="cm-rsi-ring-dial">
                    <svg aria-hidden="true" viewBox="0 0 64 64">
                      <circle className="cm-rsi-ring-bg" cx="32" cy="32" r="28" />
                      <circle
                        className="cm-rsi-ring-fg"
                        cx="32"
                        cy="32"
                        r="28"
                        strokeDasharray={dash}
                        transform="rotate(-90 32 32)"
                      />
                    </svg>
                    <span aria-hidden="true" className="cm-rsi-ring-icon">
                      <Icon size={16} />
                    </span>
                    <span className="cm-rsi-ring-ver">{task.versionLabel}</span>
                  </div>
                  <strong>{task.title}</strong>
                  <p>{task.subtitle}</p>
                  <span className="cm-rsi-ring-badge">{task.statusLabel}</span>
                </button>
              )
            })}
          </div>

          <div className="cm-rsi-invariants">
            <span>修改前锁定洁净世代快照</span>
            <span>硬红线零妥协 · 仅高分版本保留</span>
          </div>
        </div>

        <aside aria-label="合成进化趋势示意" className="cm-rsi-right">
          <div className="cm-rsi-right-head">
            <span>进化趋势 · {activeTask.title}</span>
            <code>{VERSIONS[versionIdx]}</code>
          </div>
          <Sparkline
            activeIdx={versionIdx}
            formatValue={v => `${v.toFixed(1)}%`}
            max={100}
            title="临床合规率"
            unitLabel="满分 100"
            values={activeTask.compliance}
          />
          <Sparkline
            activeIdx={versionIdx}
            formatValue={v => `${v}k`}
            max={180}
            title="单病例 Token"
            unitLabel="千 Token"
            values={activeTask.tokensK}
          />
          <Sparkline
            activeIdx={versionIdx}
            formatValue={v => `${v}s`}
            max={90}
            title="平均耗时"
            unitLabel="每次运行"
            values={activeTask.latencyS}
          />
        </aside>
      </div>

      <p className="cm-eval-foot">
        合成演进示意，非自动化跑分结果。洁净世代重置、Action Trace 与 48 次 Agent Harness 实测基准已交付；自动化多轮自进化 Runner 见演进路线图 #553。
      </p>
    </div>
  )
}
