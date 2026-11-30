import {
  OutpatientOrderGateGuidance,
  resolveOutpatientOrderPrerequisiteGate,
} from '@clinmesh/web/outpatient-order-gate'
import { PatientBanner, PatientVitals } from '@clinmesh/web/outpatient-patient-summary'
import { getWorkspaceMessages } from '@clinmesh/web/workspace-i18n'
import ShieldAlert from 'kubai-icons-react/line/icons/shield-alert'
import ShieldCheck from 'kubai-icons-react/line/icons/shield-check'
import { useMemo, useState } from 'react'
import { createLandingDoctorCaseDetail } from './landing-fixtures.ts'

type ViewMode = 'structured' | 'chat'
type EcgLeadId = 'V4' | 'V2' | 'II' | 'aVR'

interface EcgLeadSpec {
  readonly id: EcgLeadId
  readonly region: string
  readonly stLabel: string
  readonly finding: string
  readonly tone: 'bad' | 'warn' | 'ok'
  readonly pAmp: number
  readonly qAmp: number
  readonly rAmp: number
  readonly sAmp: number
  readonly stShift: number
  readonly tAmp: number
}

const ECG_LEADS: readonly EcgLeadSpec[] = [
  {
    id: 'V4',
    region: '前壁胸导联',
    stLabel: '-0.18 mV',
    finding: '水平型 ST 压低伴 T 波倒置 · 提示心内膜下缺血',
    tone: 'bad',
    pAmp: 0.11,
    qAmp: -0.06,
    rAmp: 1.05,
    sAmp: -0.22,
    stShift: -0.24,
    tAmp: -0.34,
  },
  {
    id: 'V2',
    region: '前间壁导联',
    stLabel: '-0.14 mV',
    finding: 'rS 形态伴 ST 压低 · 邻近前壁缺血延伸',
    tone: 'bad',
    pAmp: 0.08,
    qAmp: 0,
    rAmp: 0.44,
    sAmp: -0.76,
    stShift: -0.19,
    tAmp: -0.26,
  },
  {
    id: 'II',
    region: '下壁参考导联',
    stLabel: '-0.04 mV',
    finding: '窦性心律 84 bpm · 下壁无显著 ST 抬高',
    tone: 'ok',
    pAmp: 0.15,
    qAmp: -0.08,
    rAmp: 1.12,
    sAmp: -0.16,
    stShift: -0.04,
    tAmp: 0.30,
  },
  {
    id: 'aVR',
    region: '右室流出道镜像',
    stLabel: '+0.08 mV',
    finding: '镜像轻度 ST 抬高 · 需结合肌钙蛋白评估多支风险',
    tone: 'warn',
    pAmp: -0.11,
    qAmp: 0,
    rAmp: 0.14,
    sAmp: -0.90,
    stShift: 0.14,
    tAmp: -0.20,
  },
]

const ECG_VIEW_W = 320
const ECG_VIEW_H = 152
const ECG_BASELINE_Y = 82
const ECG_Y_SCALE = 34
const ECG_WAVE_START_X = 34
const ECG_WAVE_END_X = 312
const ECG_BEATS = 3

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x))
}

function sampleEcgCycle(u: number, spec: EcgLeadSpec): number {
  const p = spec.pAmp * Math.exp(-(((u - 0.14) / 0.028) ** 2))
  const q = spec.qAmp * Math.exp(-(((u - 0.255) / 0.008) ** 2))
  const r = spec.rAmp * Math.exp(-(((u - 0.285) / 0.011) ** 2))
  const s = spec.sAmp * Math.exp(-(((u - 0.315) / 0.010) ** 2))
  const stEnvelope = sigmoid((u - 0.326) / 0.009) * (1 - sigmoid((u - 0.495) / 0.024))
  const st = spec.stShift * stEnvelope
  const tWidth = u < 0.56 ? 0.056 : 0.040
  const t = spec.tAmp * Math.exp(-(((u - 0.56) / tWidth) ** 2))
  return p + q + r + s + st + t
}

function buildEcgPath(spec: EcgLeadSpec): string {
  const span = ECG_WAVE_END_X - ECG_WAVE_START_X
  const steps = 420
  const pts: string[] = []
  for (let i = 0; i <= steps; i += 1) {
    const ratio = i / steps
    const x = ECG_WAVE_START_X + ratio * span
    const cyclePhase = (ratio * ECG_BEATS) % 1
    const mv = sampleEcgCycle(cyclePhase, spec)
    const y = ECG_BASELINE_Y - mv * ECG_Y_SCALE
    pts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
  }
  return pts.join(' ')
}

const LAB_ROWS: readonly {
  name: string
  value: string
  unit: string
  range: string
  flag?: 'high'
}[] = [
  { name: '高敏肌钙蛋白 I', value: '0.086', unit: 'ng/mL', range: '< 0.040', flag: 'high' },
  { name: '肌酸激酶同工酶', value: '6.8', unit: 'ng/mL', range: '< 5.0', flag: 'high' },
  { name: '低密度脂蛋白', value: '3.6', unit: 'mmol/L', range: '< 1.8', flag: 'high' },
  { name: '血红蛋白', value: '145', unit: 'g/L', range: '130–175' },
  { name: '白细胞', value: '6.2', unit: '×10⁹/L', range: '3.5–9.5' },
  { name: '肌酐', value: '79', unit: 'µmol/L', range: '57–111' },
  { name: '血钾', value: '4.2', unit: 'mmol/L', range: '3.5–5.3' },
  { name: '空腹血糖', value: '5.4', unit: 'mmol/L', range: '3.9–6.1' },
  { name: '国际标准化比值', value: '1.0', unit: '', range: '0.8–1.2' },
]

const TREND = [
  { t: '09:10', v: 0.012 },
  { t: '09:40', v: 0.021 },
  { t: '10:20', v: 0.048 },
  { t: '11:00', v: 0.086 },
] as const

const BILL = [
  { label: '医保基金', amount: 2297.73, tone: 'accent' },
  { label: '个人账户', amount: 20, tone: 'ok' },
  { label: '患者现金', amount: 1878.45, tone: 'neutral' },
] as const
const BILL_TOTAL = 4196.18

function yen(v: number): string {
  return `¥${v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function TrendChart(): React.JSX.Element {
  const W = 320
  const H = 132
  const pad = { l: 8, r: 8, t: 18, b: 22 }
  const max = 0.1
  const x = (i: number): number => pad.l + (i / (TREND.length - 1)) * (W - pad.l - pad.r)
  const y = (v: number): number => pad.t + (1 - v / max) * (H - pad.t - pad.b)
  const line = TREND.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')
  const area = `${line} L${x(TREND.length - 1).toFixed(1)},${H - pad.b} L${x(0).toFixed(1)},${H - pad.b} Z`
  return (
    <svg aria-label="高敏肌钙蛋白 I 趋势：从 0.012 升至 0.086 ng/mL，超过 0.040 阈值" className="cm-trend" role="img" viewBox={`0 0 ${W} ${H}`}>
      <defs>
        <linearGradient id="cm-trend-fill" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--cm-bad)" stopOpacity="0.22" />
          <stop offset="100%" stopColor="var(--cm-bad)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <line className="cm-trend-threshold" x1={pad.l} x2={W - pad.r} y1={y(0.04)} y2={y(0.04)} />
      <text className="cm-trend-threshold-label" x={pad.l + 2} y={y(0.04) - 5}>阈值 0.040</text>
      <path d={area} fill="url(#cm-trend-fill)" />
      <path d={line} fill="none" stroke="var(--cm-bad)" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.25" />
      {TREND.map((p, i) => (
        <g key={p.t}>
          <circle cx={x(i)} cy={y(p.v)} fill="var(--cm-surface)" r={i === TREND.length - 1 ? 4.5 : 3.5} stroke="var(--cm-bad)" strokeWidth="2" />
          <text className="cm-trend-axis" textAnchor={i === 0 ? 'start' : i === TREND.length - 1 ? 'end' : 'middle'} x={x(i)} y={H - 6}>{p.t}</text>
        </g>
      ))}
    </svg>
  )
}

/**
 * Thesys 式结构化数据展示：用代表性的病历、检验、心电图、临床提示与费用组件，让访问者一眼看到医院环境的丰富程度。
 * 患者横幅、生命体征与开单前置门禁直接复用 @clinmesh/web 真实组件。
 */
export function ThesysClinicalShowcase(): React.JSX.Element {
  const [mode, setMode] = useState<ViewMode>('structured')
  const [ecgLead, setEcgLead] = useState<EcgLeadId>('V4')
  const [showStCaliper, setShowStCaliper] = useState(true)
  const [gateNotice, setGateNotice] = useState<string | null>(null)

  const messages = useMemo(() => getWorkspaceMessages('zh-CN'), [])
  const readyDetail = useMemo(() => createLandingDoctorCaseDetail('ready'), [])
  const unsignedDetail = useMemo(() => createLandingDoctorCaseDetail('unsigned'), [])
  const unsignedGate = useMemo(
    () => resolveOutpatientOrderPrerequisiteGate(unsignedDetail, section => {
      setGateNotice(section === 'record' ? '在真实工作台中，这里会跳转到病历区继续签署。' : '在真实工作台中，这里会跳转到诊断区确认主诊断。')
    }),
    [unsignedDetail],
  )

  const activeLead = ECG_LEADS.find(item => item.id === ecgLead) ?? ECG_LEADS[0]!
  const ecgPath = useMemo(() => buildEcgPath(activeLead), [activeLead])
  const beatWidth = (ECG_WAVE_END_X - ECG_WAVE_START_X) / ECG_BEATS
  const stCaliperX = ECG_WAVE_START_X + beatWidth * 1.41
  const stCaliperY = ECG_BASELINE_Y - activeLead.stShift * ECG_Y_SCALE
  const waveStroke = activeLead.tone === 'bad'
    ? '#34d399'
    : activeLead.tone === 'warn'
      ? '#60a5fa'
      : '#34d399'
  const stAccent = activeLead.tone === 'bad'
    ? '#f87171'
    : activeLead.tone === 'warn'
      ? '#fbbf24'
      : '#38bdf8'

  return (
    <section className="cm-section" id="data">
      <header className="cm-section-head">
        <span className="cm-eyebrow">丰富的临床数据</span>
        <h2>Agent 面对的不是一段文字，<br />而是一家完整的医院</h2>
        <p>
          病历、检验、心电图、临床提示、费用与医保——每一项都是结构化、有状态、可被操作的数据。下面的卡片直接复用产品中的真实组件，数据均为合成。
        </p>
      </header>

      <div className="cm-mode-switch-wrap">
        <div aria-label="切换展示方式" className="cm-mode-switch" role="radiogroup">
          <button aria-checked={mode === 'structured'} onClick={() => { setMode('structured') }} role="radio" type="button">
            ClinMesh 结构化环境
          </button>
          <button aria-checked={mode === 'chat'} onClick={() => { setMode('chat') }} role="radio" type="button">
            普通聊天回答
          </button>
        </div>
      </div>

      <div className="cm-bento-wrap" data-mode={mode}>
        <div aria-hidden={mode === 'chat'} className="cm-bento" inert={mode === 'chat'}>
          <article className="cm-card cm-card--patient">
            <header className="cm-card-head">
              <span>患者概览</span>
              <span className="cm-card-meta">
                <span className="cm-real-badge">真实组件</span>
                门诊 · 接诊中
              </span>
            </header>
            <div className="clinmesh-web-root cm-real" data-clinmesh-app="web">
              <PatientBanner detail={readyDetail} messages={messages} statusText="接诊中 · 待查阅肌钙蛋白报告" />
              <div className="cm-real-vitals">
                <PatientVitals detail={readyDetail} messages={messages} />
              </div>
            </div>
          </article>

          <article className="cm-card cm-card--labs">
            <header className="cm-card-head">
              <span>检验报告</span>
              <span className="cm-card-meta">
                <i aria-hidden="true" className="cm-tube" style={{ background: 'var(--specimen-cap-purple)' }} />
                <i aria-hidden="true" className="cm-tube" style={{ background: 'var(--specimen-cap-yellow)' }} />
                <i aria-hidden="true" className="cm-tube" style={{ background: 'var(--specimen-cap-blue)' }} />
                已签发 10:58
              </span>
            </header>
            <table className="cm-lab-table">
              <thead>
                <tr>
                  <th scope="col">项目</th>
                  <th className="num" scope="col">结果</th>
                  <th className="num" scope="col">参考</th>
                </tr>
              </thead>
              <tbody>
                {LAB_ROWS.map(row => (
                  <tr data-flag={row.flag ?? 'normal'} key={row.name}>
                    <td>{row.name}</td>
                    <td className="num">
                      <b>{row.value}</b>
                      {row.flag === 'high' && <span className="cm-flag">↑</span>}
                      <small>{row.unit}</small>
                    </td>
                    <td className="num cm-lab-range">{row.range}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="cm-card-note">3 支采血管合管送检 · 9 项术前常规已回报</p>
          </article>

          <article className="cm-card cm-card--trend">
            <header className="cm-card-head">
              <span>肌钙蛋白趋势</span>
              <span className="cm-status" data-tone="bad">0.086 ↑</span>
            </header>
            <TrendChart />
            <dl className="cm-mini-stats">
              <div><dt>首测</dt><dd>0.012</dd></div>
              <div><dt>峰值</dt><dd data-tone="bad">0.086</dd></div>
              <div><dt>升幅</dt><dd>×7.2</dd></div>
            </dl>
          </article>

          <article className="cm-card cm-card--imaging cm-card--ecg">
            <header className="cm-card-head">
              <span>12 导联心电图</span>
              <span className="cm-card-meta">
                <span className="cm-ecg-hr">84 bpm</span>
                合成波形 · 25 mm/s
              </span>
            </header>
            <div className="cm-ecg-stage">
              <div className="cm-ecg-hud">
                <span className="cm-ecg-lead-tag">{activeLead.id} · {activeLead.region}</span>
                <span className="cm-ecg-st-pill" data-tone={activeLead.tone}>ST {activeLead.stLabel}</span>
              </div>
              <svg
                aria-label={`合成心电图波形，${activeLead.id} 导联（${activeLead.region}），心率 84 次/分，ST 偏移 ${activeLead.stLabel}`}
                role="img"
                viewBox={`0 0 ${ECG_VIEW_W} ${ECG_VIEW_H}`}
              >
                <defs>
                  <pattern height="5" id="cm-ecg-minor" patternUnits="userSpaceOnUse" width="5">
                    <path d="M 5 0 L 0 0 0 5" fill="none" stroke="rgba(52, 211, 153, 0.08)" strokeWidth="0.5" />
                  </pattern>
                  <pattern height="25" id="cm-ecg-major" patternUnits="userSpaceOnUse" width="25">
                    <rect fill="url(#cm-ecg-minor)" height="25" width="25" />
                    <path d="M 25 0 L 0 0 0 25" fill="none" stroke="rgba(52, 211, 153, 0.19)" strokeWidth="0.7" />
                  </pattern>
                </defs>
                <rect fill="#07110e" height={ECG_VIEW_H} width={ECG_VIEW_W} />
                <rect fill="url(#cm-ecg-major)" height={ECG_VIEW_H} width={ECG_VIEW_W} />

                {/* 1 mV 标准定标方波（10 mm） */}
                <path
                  d={`M 8 ${ECG_BASELINE_Y} H 14 V ${ECG_BASELINE_Y - 30} H 24 V ${ECG_BASELINE_Y} H 30`}
                  fill="none"
                  stroke="rgba(148, 163, 184, 0.65)"
                  strokeLinejoin="miter"
                  strokeWidth="1.2"
                />
                <text fill="rgba(148, 163, 184, 0.65)" fontFamily="ui-monospace, monospace" fontSize="6.5" x="11" y={ECG_BASELINE_Y + 12}>1mV</text>

                {/* 等电位参考基线 + J+60ms ST 偏移标尺 */}
                {showStCaliper && (
                  <g>
                    <line
                      stroke="rgba(148, 163, 184, 0.42)"
                      strokeDasharray="3 3"
                      strokeWidth="0.9"
                      x1={ECG_WAVE_START_X}
                      x2={ECG_WAVE_END_X}
                      y1={ECG_BASELINE_Y}
                      y2={ECG_BASELINE_Y}
                    />
                    <rect
                      fill={stAccent}
                      fillOpacity="0.16"
                      height={Math.max(2, Math.abs(stCaliperY - ECG_BASELINE_Y))}
                      rx="1.5"
                      width="20"
                      x={stCaliperX - 8}
                      y={Math.min(ECG_BASELINE_Y, stCaliperY)}
                    />
                    <line
                      stroke={stAccent}
                      strokeWidth="1.4"
                      x1={stCaliperX + 2}
                      x2={stCaliperX + 2}
                      y1={ECG_BASELINE_Y}
                      y2={stCaliperY}
                    />
                    <circle cx={stCaliperX + 2} cy={stCaliperY} fill={stAccent} r="2.4" />
                    <text
                      fill={stAccent}
                      fontFamily="ui-monospace, monospace"
                      fontSize="7.5"
                      fontWeight="600"
                      x={stCaliperX - 8}
                      y={activeLead.stShift < 0 ? ECG_BASELINE_Y + 28 : ECG_BASELINE_Y - 14}
                    >
                      {`J+60 ${activeLead.stLabel}`}
                    </text>
                  </g>
                )}

                {/* 柔光外层 + 锐利主波形 */}
                <path
                  d={ecgPath}
                  fill="none"
                  opacity="0.28"
                  stroke={waveStroke}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="4.4"
                />
                <path
                  className="cm-ecg-trace"
                  d={ecgPath}
                  fill="none"
                  stroke={waveStroke}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.65"
                />

                <text fill="rgba(148, 163, 184, 0.72)" fontFamily="ui-monospace, monospace" fontSize="7" x="8" y={ECG_VIEW_H - 7}>
                  10 mm/mV · PR 164 ms · QTc 438 ms
                </text>
              </svg>
            </div>
            <div className="cm-ecg-controls">
              <div aria-label="选择心电导联" className="cm-seg" role="group">
                {ECG_LEADS.map(lead => (
                  <button
                    aria-pressed={ecgLead === lead.id}
                    key={lead.id}
                    onClick={() => { setEcgLead(lead.id) }}
                    type="button"
                  >
                    {lead.id}
                  </button>
                ))}
              </div>
              <button
                aria-pressed={showStCaliper}
                className="cm-ecg-caliper-btn"
                onClick={() => { setShowStCaliper(prev => !prev) }}
                type="button"
              >
                ST 标尺
              </button>
            </div>
            <p className="cm-ecg-finding" data-tone={activeLead.tone}>{activeLead.finding}</p>
          </article>

          <article className="cm-card cm-card--alerts">
            <header className="cm-card-head">
              <span>临床提示</span>
              <span className="cm-card-meta">
                <span className="cm-real-badge">含真实门禁组件</span>
                指南溯源
              </span>
            </header>
            <div className="cm-alert" data-tone="bad">
              <ShieldAlert aria-hidden="true" size={16} />
              <div>
                <strong>过敏冲突 · 已拦截</strong>
                <p>阿莫西林属青霉素类，与患者过敏史冲突，任何角色与 Agent 均不可越过。</p>
              </div>
            </div>
            <div className="cm-alert" data-tone="warn">
              <ShieldCheck aria-hidden="true" size={16} />
              <div>
                <strong>出院质控 · 他汀未开立</strong>
                <p>LDL-C 3.6 mmol/L，NSTE-ACS 指南建议高强度他汀维持治疗。</p>
              </div>
            </div>
            <div className="clinmesh-web-root cm-real cm-real--gate" data-clinmesh-app="web">
              <OutpatientOrderGateGuidance gate={unsignedGate} locale="zh-CN" />
            </div>
            {gateNotice !== null && <p className="cm-card-note" role="status">{gateNotice}</p>}
          </article>

          <article className="cm-card cm-card--billing">
            <header className="cm-card-head">
              <span>费用与医保</span>
              <span className="cm-card-meta">CHS-DRG 3.0</span>
            </header>
            <div className="cm-bill-total">
              <span>住院医疗总额</span>
              <strong>{yen(BILL_TOTAL)}</strong>
            </div>
            <div aria-hidden="true" className="cm-bill-bar">
              {BILL.map(b => (
                <i data-tone={b.tone} key={b.label} style={{ flexGrow: b.amount }} />
              ))}
            </div>
            <ul className="cm-bill-legend">
              {BILL.map(b => (
                <li data-tone={b.tone} key={b.label}>
                  <i aria-hidden="true" />
                  <span>{b.label}</span>
                  <b>{yen(b.amount)}</b>
                </li>
              ))}
            </ul>
            <div className="cm-drg">
              <span className="cm-drg-code">FM39</span>
              <div>
                <strong>经皮冠状动脉支架植入</strong>
                <span>造影转支架后由 FM59 跃迁 · 支付参考 ¥12,000</span>
              </div>
            </div>
          </article>
        </div>

        {mode === 'chat' && (
          <div className="cm-chat-overlay">
            <div className="cm-chat-card">
              <span className="cm-chat-who">通用医疗聊天机器人</span>
              <p>
                患者 58 岁出现阵发性胸闷，需警惕急性冠脉综合征。建议完善心电图和心肌损伤标志物检查；如无禁忌，可考虑抗血小板治疗。若症状加重请及时就医。
              </p>
              <ul>
                <li>看不到过敏史与既往检验数值</li>
                <li>无法开单、无法触发门禁或产生费用</li>
                <li>没有岗位协作，也没有可评测的操作轨迹</li>
              </ul>
              <button className="cm-pill cm-pill--dark" onClick={() => { setMode('structured') }} type="button">
                切回结构化环境
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
