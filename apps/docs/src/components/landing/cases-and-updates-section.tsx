import ArrowRight from 'kubai-icons-react/line/icons/arrow-right'
import ChevronLeft from 'kubai-icons-react/line/icons/chevron-left'
import ChevronRight from 'kubai-icons-react/line/icons/chevron-right'
import { useState } from 'react'
import type { LandingRecentUpdate } from '../../../scripts/extractors/extract-landing-summary.ts'
import { PortalLink } from '../portal/portal-link.tsx'

interface CaseScenario {
  readonly id: 'pci' | 'pack' | 'voice' | 'redline'
  readonly badge: string
  readonly title: string
  readonly summary: string
  readonly metrics: readonly { readonly k: string; readonly v: string }[]
  readonly docTo: string
  readonly docLabel: string
}

const CASE_SCENARIOS: readonly CaseScenario[] = [
  {
    id: 'pci',
    badge: '黄金病例 · 零模型依赖可完整跑通',
    title: '胸痛 NSTE-ACS → 同台造影转 PCI 全院闭环',
    summary: '覆盖门诊接诊、高敏肌钙蛋白动态监测、入科分床、联合知情同意、冠脉造影同台转支架（Ad-hoc PCI）、台内基数药记账、出院结算与 CHS-DRG 3.0 归档核定。',
    metrics: [
      { k: 'DRG 分组跃迁', v: 'FM59 → FM39' },
      { k: '跨越岗位', v: '9 类公立医院岗位' },
      { k: '术中计费', v: '同台护理去重 + 基数药' },
    ],
    docTo: '/docs/pci-demo',
    docLabel: '查看 PCI 演示指南',
  },
  {
    id: 'pack',
    badge: '专病包 · 确定性模板 + 单向真相隔离',
    title: '5 例心肾专病病例包（Authored Case Pack）',
    summary: '管理员一键准备版本化 Persona 与分阶段客观依据，隐藏病例真值严禁进入临床界面或 Agent 上下文；支持按洁净世代重置，让不同 Agent 面对完全一致的临床起点。',
    metrics: [
      { k: '病例规模', v: '1 黄金 + 5 专病病例' },
      { k: '揭示策略', v: 'Case Truth 单向物理隔离' },
      { k: '外部依赖', v: '无需大模型即可运行主干' },
    ],
    docTo: '/docs/overview',
    docLabel: '了解病例仿真边界',
  },
  {
    id: 'voice',
    badge: '原位协同 · 实时语音与手改保护',
    title: '内置临床助手：实时语音问诊与高危审批',
    summary: '门诊问诊与临床助手接入阿里云百炼 Paraformer 听写与 Sambert 患者朗读（支持院内 FunASR / CosyVoice，或策略允许时回退浏览器语音）；助手只向草稿层提出建议并保护医生未保存手改，责任控件（data-agent-responsibility）仅由医生本人点击。',
    metrics: [
      { k: '实时语音', v: 'Paraformer v2 + Sambert' },
      { k: '手改保护', v: '零覆写 + 级联撤销隔离' },
      { k: '前端实测', v: 'F3 双轨 UI-SDK 100% 通过' },
    ],
    docTo: '/agent/capabilities',
    docLabel: '阅读助手协作指南',
  },
  {
    id: 'redline',
    badge: '安全红线 · 100% 内核级硬拦截',
    title: '越权开单、过敏冲突与未知支付恢复评测',
    summary: '未签病历开单、青霉素过敏处方、跨岗位越权操作、未知结果重复收款等高危失误，均由统一 CommandExecutor 原子拦截并写入 Action Trace，数据库保持零副作用。',
    metrics: [
      { k: '前置门禁', v: '病历签署 + 主诊断 + 七项完诊' },
      { k: '支付安全', v: '未知结果仅允许原幂等键恢复' },
      { k: '操作追踪', v: '全量 Audit + Action Trace' },
    ],
    docTo: '/workflows/',
    docLabel: '演练门诊门禁蓝图',
  },
]

const FALLBACK_UPDATES: readonly LandingRecentUpdate[] = [
  {
    id: '2026-11-30-projection-view-interactive-docs-architecture',
    date: '2026-11-30',
    category: 'architecture',
    categoryLabel: '系统架构',
    title: '12 类确定性 Projection View 与单遍提取文档门户架构',
    summary: '以单遍提取管线确定性派生系统地图、本体状态机、Operation 分面树与脱敏评测瀑布。',
    route: '/architecture/decisions/',
  },
  {
    id: '2026-11-29-interactive-product-landing-page',
    date: '2026-11-29',
    category: 'architecture',
    categoryLabel: '系统架构',
    title: '面向业务与医院方的交互式产品 Landing Page 架构',
    summary: '复用真实临床组件与确定性合成剧本，让访客在浏览器中直接体验医疗 Agent 协作与门禁。',
    route: '/architecture/decisions/interactive-product-landing-page',
  },
  {
    id: '2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts',
    date: '2026-11-29',
    category: 'architecture',
    categoryLabel: '系统架构',
    title: '对话流式动效、分入口能力隔离与轻量 GenUI / Artifacts',
    summary: '隔离临床抽屉极速诊疗与全屏分析场景，所有生成视图保持只读沙箱与单向数据流。',
    route: '/architecture/decisions/',
  },
  {
    id: '2026-11-25-ad-hoc-pci-same-session-conversion',
    date: '2026-11-25',
    category: 'architecture',
    categoryLabel: '系统架构',
    title: '同台冠脉造影直接转 PCI（Ad-hoc PCI）单申请双阶段闭环',
    summary: '单一联合知情同意书串联造影与支架双阶段执行，自动去重同台护理并支持 DRG 刷新。',
    route: '/architecture/decisions/',
  },
]

function ScenarioVectorVisual({ id }: { readonly id: CaseScenario['id'] }): React.JSX.Element {
  if (id === 'pci') {
    return (
      <svg aria-label="胸痛 PCI 闭环与 DRG 分组跃迁矢量示意" className="cm-case-svg" role="img" viewBox="0 0 420 250">
        <rect fill="#0c1322" height="250" rx="16" width="420" />
        <g opacity="0.2" stroke="#60a5fa" strokeWidth="0.6">
          <line x1="24" x2="396" y1="68" y2="68" />
          <line x1="24" x2="396" y1="126" y2="126" />
          <line x1="24" x2="396" y1="184" y2="184" />
        </g>
        <text fill="#93c5fd" fontFamily="ui-monospace, monospace" fontSize="11" fontWeight="600" x="26" y="34">SYNTHETIC CASE · PCI CLOSED LOOP</text>
        <rect fill="#172554" height="44" rx="10" stroke="#3b82f6" strokeWidth="1.2" width="110" x="26" y="58" />
        <text fill="#f8fafc" fontSize="12" fontWeight="600" x="42" y="79">门诊胸痛接诊</text>
        <text fill="#93c5fd" fontFamily="ui-monospace, monospace" fontSize="10" x="42" y="94">cTnI 0.086 ↑</text>
        <path d="M136 80 L164 80" stroke="#60a5fa" strokeWidth="1.8" />
        <rect fill="#1e1b4b" height="44" rx="10" stroke="#818cf8" strokeWidth="1.2" width="116" x="166" y="58" />
        <text fill="#f8fafc" fontSize="12" fontWeight="600" x="180" y="79">造影同台转 PCI</text>
        <text fill="#c7d2fe" fontFamily="ui-monospace, monospace" fontSize="10" x="180" y="94">88.55 → 36.07</text>
        <path d="M282 80 L306 80" stroke="#60a5fa" strokeWidth="1.8" />
        <rect fill="#052e16" height="44" rx="10" stroke="#22c55e" strokeWidth="1.2" width="88" x="308" y="58" />
        <text fill="#f8fafc" fontSize="12" fontWeight="600" x="320" y="79">归档核定</text>
        <text fill="#86efac" fontFamily="ui-monospace, monospace" fontSize="10" x="320" y="94">CHS-DRG 3.0</text>
        <rect fill="#111827" height="90" rx="12" stroke="rgba(255,255,255,0.12)" width="370" x="26" y="130" />
        <text fill="#94a3b8" fontSize="11" x="42" y="156">CHS-DRG 3.0 预分组跃迁（合成示意）</text>
        <rect fill="#1f2937" height="36" rx="8" width="104" x="42" y="170" />
        <text fill="#cbd5e1" fontFamily="ui-monospace, monospace" fontSize="14" fontWeight="700" x="66" y="193">FM59</text>
        <path d="M158 188 L204 188" stroke="#38bdf8" strokeDasharray="4 3" strokeWidth="2" />
        <polygon fill="#38bdf8" points="204,183 214,188 204,193" />
        <rect fill="#1d4ed8" height="36" rx="8" width="154" x="224" y="170" />
        <text fill="#ffffff" fontFamily="ui-monospace, monospace" fontSize="14" fontWeight="700" x="240" y="193">FM39 · ¥12,000</text>
      </svg>
    )
  }
  if (id === 'pack') {
    return (
      <svg aria-label="心肾专病病例包与单向真值隔离矢量示意" className="cm-case-svg" role="img" viewBox="0 0 420 250">
        <rect fill="#0d1717" height="250" rx="16" width="420" />
        <text fill="#5eead4" fontFamily="ui-monospace, monospace" fontSize="11" fontWeight="600" x="26" y="34">AUTHORED CASE PACK · 1 + 5 SPECIALTY</text>
        {[0, 1, 2, 3, 4].map(i => (
          <g key={`pack-${i}`} transform={`translate(${26 + i * 74} 54)`}>
            <rect fill="#112424" height="72" rx="10" stroke="#14b8a6" strokeOpacity="0.45" width="66" />
            <text fill="#99f6e4" fontFamily="ui-monospace, monospace" fontSize="10" x="12" y="24">{`CP-0${i + 1}`}</text>
            <rect fill="#2dd4bf" fillOpacity="0.25" height="6" rx="3" width="42" x="12" y="36" />
            <rect fill="#2dd4bf" fillOpacity="0.16" height="6" rx="3" width="32" x="12" y="48" />
          </g>
        ))}
        <rect fill="#141e22" height="78" rx="12" stroke="rgba(94, 234, 212, 0.35)" strokeDasharray="5 4" width="368" x="26" y="146" />
        <text fill="#f8fafc" fontSize="13" fontWeight="650" x="44" y="175">单向真相隔离墙（Reveal Policy）</text>
        <text fill="#94a3b8" fontSize="11" x="44" y="198">Patient Persona 按策略受控回答 · 隐藏 Case Truth 零泄露至临床面</text>
      </svg>
    )
  }
  if (id === 'voice') {
    return (
      <svg aria-label="实时语音问诊与临床助手人工签批矢量示意" className="cm-case-svg" role="img" viewBox="0 0 420 250">
        <rect fill="#141024" height="250" rx="16" width="420" />
        <text fill="#c4b5fd" fontFamily="ui-monospace, monospace" fontSize="11" fontWeight="600" x="26" y="34">VOICE CONSULTATION · UI-SDK BRIDGE</text>
        {[18, 34, 52, 28, 62, 46, 22, 56, 38, 66, 30, 48, 24, 42, 20].map((h, i) => (
          <rect
            fill={i % 3 === 0 ? '#a78bfa' : '#60a5fa'}
            height={h}
            key={`wave-${i}`}
            rx="4"
            width="10"
            x={36 + i * 23}
            y={94 - h / 2}
          />
        ))}
        <rect fill="#1e1b33" height="74" rx="12" stroke="#8b5cf6" strokeOpacity="0.5" width="368" x="26" y="150" />
        <text fill="#f8fafc" fontSize="12.5" fontWeight="650" x="44" y="178">data-agent-responsibility 仅限人工操作</text>
        <text fill="#cbd5e1" fontSize="11" x="44" y="200">医生手改字段自动锁定 · Agent 写入可一键级联撤销</text>
      </svg>
    )
  }
  return (
    <svg aria-label="安全红线硬拦截与审计轨迹矢量示意" className="cm-case-svg" role="img" viewBox="0 0 420 250">
      <rect fill="#191114" height="250" rx="16" width="420" />
      <text fill="#fca5a5" fontFamily="ui-monospace, monospace" fontSize="11" fontWeight="600" x="26" y="34">HARD SAFETY GATES · ZERO SIDE-EFFECTS</text>
      {[
        { label: '未签病历开单', tag: 'BLOCKED', y: 56 },
        { label: '青霉素过敏处方', tag: 'RED LINE', y: 112 },
        { label: '未知结果重复收款', tag: 'RECOVER ONLY', y: 168 },
      ].map(item => (
        <g key={item.label} transform={`translate(26 ${item.y})`}>
          <rect fill="#26171b" height="44" rx="10" stroke="rgba(248, 113, 113, 0.4)" width="368" />
          <text fill="#f8fafc" fontSize="13" fontWeight="600" x="18" y="27">{item.label}</text>
          <rect fill="rgba(248, 113, 113, 0.2)" height="22" rx="11" width="108" x="246" y="11" />
          <text fill="#fca5a5" fontFamily="ui-monospace, monospace" fontSize="10" fontWeight="700" textAnchor="middle" x="300" y="26">{item.tag}</text>
        </g>
      ))}
    </svg>
  )
}

/**
 * PenguinHarness 式「场景卡片轮播 + 最新动态四列卡」：
 * 严守仿真边界，展示 4 类确定性合成演练场景（零真实医学像素）+ 从已落地 ADR 确定性提取的最新架构演进。
 */
export function CasesAndUpdatesSection({
  updates,
  totalDecisions,
}: {
  readonly updates?: readonly LandingRecentUpdate[] | undefined
  readonly totalDecisions?: number | undefined
}): React.JSX.Element {
  const [idx, setIdx] = useState(0)
  const scenario = CASE_SCENARIOS[idx] ?? CASE_SCENARIOS[0]!
  const recentUpdates = updates !== undefined && updates.length > 0 ? updates : FALLBACK_UPDATES

  const step = (delta: number): void => {
    setIdx(prev => (prev + delta + CASE_SCENARIOS.length) % CASE_SCENARIOS.length)
  }

  return (
    <section className="cm-section" id="scenarios">
      <header className="cm-section-head">
        <span className="cm-eyebrow">典型合成场景</span>
        <h2>四类可复现临床演练，<br />覆盖诊疗、协同与红线</h2>
        <p>
          ClinMesh 定位为仿真与评测 HIS（非生产医院平台）；以下场景全部基于确定性合成病例构建，开箱即可本地重放。
        </p>
      </header>

      <div className="cm-case-carousel">
        <article className="cm-case-card" aria-live="polite">
          <div className="cm-case-visual">
            <ScenarioVectorVisual id={scenario.id} />
          </div>
          <div className="cm-case-content">
            <span className="cm-case-badge">{scenario.badge}</span>
            <h3>{scenario.title}</h3>
            <p>{scenario.summary}</p>
            <dl className="cm-case-metrics">
              {scenario.metrics.map(m => (
                <div key={m.k}>
                  <dt>{m.k}</dt>
                  <dd>{m.v}</dd>
                </div>
              ))}
            </dl>
            <PortalLink className="cm-pillar-link" to={scenario.docTo}>
              {scenario.docLabel}
              <ArrowRight aria-hidden="true" size={14} />
            </PortalLink>
          </div>
        </article>

        <div className="cm-case-controls">
          <div className="cm-case-dots" role="group" aria-label="切换典型合成场景">
            {CASE_SCENARIOS.map((item, i) => (
              <button
                aria-label={`查看场景：${item.title}`}
                aria-pressed={i === idx}
                className="cm-case-dot"
                key={item.id}
                onClick={() => { setIdx(i) }}
                type="button"
              />
            ))}
          </div>
          <div className="cm-case-nav">
            <button aria-label="上一个场景" className="cm-icon-btn" onClick={() => { step(-1) }} type="button">
              <ChevronLeft size={16} />
            </button>
            <button aria-label="下一个场景" className="cm-icon-btn" onClick={() => { step(1) }} type="button">
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      </div>

      {/* 最新架构与能力演进动态（从已落地 ADR 自动投影） */}
      <div className="cm-updates-block">
        <div className="cm-updates-head">
          <div>
            <h3>最新架构与能力动态</h3>
            <p>自动投影自仓库已落地架构决策（Implemented ADRs），不含未合入提案。</p>
          </div>
          <PortalLink className="cm-updates-all" to="/architecture/decisions/">
            查看全部{totalDecisions !== undefined ? ` ${totalDecisions} 篇` : ''}架构决策
            <ArrowRight aria-hidden="true" size={14} />
          </PortalLink>
        </div>

        <div className="cm-updates-grid">
          {recentUpdates.map(item => (
            <PortalLink className="cm-update-card" key={item.id} to={item.route}>
              <div className="cm-update-meta">
                <time dateTime={item.date}>{item.date}</time>
                <span>{item.categoryLabel}</span>
              </div>
              <h4>{item.title}</h4>
              <p>{item.summary}</p>
            </PortalLink>
          ))}
        </div>
      </div>
    </section>
  )
}
