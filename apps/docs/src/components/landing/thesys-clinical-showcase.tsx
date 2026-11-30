import {
  OutpatientOrderGateGuidance,
  resolveOutpatientOrderPrerequisiteGate,
} from '@clinmesh/web/outpatient-order-gate'
import { PatientBanner, PatientVitals } from '@clinmesh/web/outpatient-patient-summary'
import { getWorkspaceMessages } from '@clinmesh/web/workspace-i18n'
import { ShieldAlert, ShieldCheck } from 'lucide-react'
import { useMemo, useState } from 'react'
import { createLandingDoctorCaseDetail } from './landing-fixtures.ts'

type ViewMode = 'structured' | 'chat'
type CtWindow = 'lung' | 'mediastinal' | 'bone'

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

const CT_PALETTE: Record<CtWindow, { label: string; lung: string; soft: string; bone: string }> = {
  lung: { label: '肺窗', lung: '#25384d', soft: '#5d6f86', bone: '#d7e2f0' },
  mediastinal: { label: '纵隔窗', lung: '#0d1218', soft: '#9aaec6', bone: '#eef4fb' },
  bone: { label: '骨窗', lung: '#07090c', soft: '#29313c', bone: '#ffffff' },
}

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
 * Thesys 式结构化数据展示：用代表性的病历、检验、影像、临床提示与费用组件，让访问者一眼看到医院环境的丰富程度。
 * 患者横幅、生命体征与开单前置门禁直接复用 @clinmesh/web 真实组件。
 */
export function ThesysClinicalShowcase(): React.JSX.Element {
  const [mode, setMode] = useState<ViewMode>('structured')
  const [ctWindow, setCtWindow] = useState<CtWindow>('mediastinal')
  const [ctSlice, setCtSlice] = useState(24)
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

  const ct = CT_PALETTE[ctWindow]
  const lesion = Math.max(0.15, 1 - Math.abs(ctSlice - 24) / 14)

  return (
    <section className="cm-section" id="data">
      <header className="cm-section-head">
        <span className="cm-eyebrow">丰富的临床数据</span>
        <h2>Agent 面对的不是一段文字，<br />而是一家完整的医院</h2>
        <p>
          病历、检验、影像、临床提示、费用与医保——每一项都是结构化、有状态、可被操作的数据。下面的卡片直接复用产品中的真实组件，数据均为合成。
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

          <article className="cm-card cm-card--imaging">
            <header className="cm-card-head">
              <span>胸部 CT</span>
              <span className="cm-card-meta">合成示意 · 非真实影像</span>
            </header>
            <div className="cm-ct-stage">
              <svg aria-label={`合成胸部 CT 矢量示意，${ct.label}，第 ${ctSlice} 层`} role="img" viewBox="0 0 240 150">
                <rect fill="#000" height="150" width="240" />
                <ellipse cx="120" cy="78" fill="none" rx="88" ry="58" stroke={ct.bone} strokeOpacity="0.85" strokeWidth="4" />
                <ellipse cx="80" cy="76" fill={ct.lung} rx="32" ry="42" />
                <ellipse cx="160" cy="76" fill={ct.lung} rx="32" ry="42" />
                <ellipse cx="124" cy="78" fill={ct.soft} rx="25" ry="29" />
                <circle cx="120" cy="124" fill={ct.bone} r="7" />
                <circle cx="136" cy="68" fill="#f5c76e" opacity={lesion} r="4.5" />
                <circle cx="136" cy="68" fill="none" opacity={lesion} r="11" stroke="#7fb2ff" strokeDasharray="3 2" strokeWidth="1.2" />
                <text fill="#7fb2ff" fontFamily="ui-monospace, monospace" fontSize="8" x="8" y="14">{`SYNTHETIC · ${ct.label} · ${ctSlice}/48`}</text>
              </svg>
            </div>
            <div className="cm-ct-controls">
              <div className="cm-seg" role="group" aria-label="窗宽窗位">
                {(Object.keys(CT_PALETTE) as CtWindow[]).map(w => (
                  <button aria-pressed={ctWindow === w} key={w} onClick={() => { setCtWindow(w) }} type="button">
                    {CT_PALETTE[w].label}
                  </button>
                ))}
              </div>
              <input
                aria-label="调整层面"
                max={48}
                min={1}
                onChange={ev => { setCtSlice(Number(ev.target.value)) }}
                type="range"
                value={ctSlice}
              />
            </div>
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
