import type { KubaiIconComponent } from 'kubai-icons-react'
import Cpu from 'kubai-icons-react/icons/cpu'
import Database from 'kubai-icons-react/icons/database'
import ShieldCheck from 'kubai-icons-react/icons/shield-check'
import ArrowUpRight from 'kubai-icons-react/line/icons/arrow-up-right'
import type { LandingSummaryProjection } from '../../../scripts/extractors/extract-landing-summary.ts'
import { PortalLink } from '../portal/portal-link.tsx'

interface TrustAnchor {
  readonly sub: string
  readonly title: string
  readonly icon: KubaiIconComponent
}

interface SpecRow {
  readonly metric: string
  readonly label: string
  readonly items: readonly { readonly text: string; readonly to?: string }[]
  readonly moreLabel: string
  readonly moreTo: string
}

const TRUST_ANCHORS: readonly TrustAnchor[] = [
  { sub: 'Node.js + SQLite 单进程', title: '开箱本地部署', icon: Cpu },
  { sub: 'FHIR R5 5.0.0 + 共享内核', title: '受控业务命令', icon: Database },
  { sub: '单向隐藏真值隔离', title: '100% 合成数据', icon: ShieldCheck },
]

/**
 * PenguinHarness 式首屏下方「三列信任锚点 + 三行生态能力规格矩阵」，
 * 补充模型/语音源、临床标准底座与合成病例/评测集的可点击全貌。
 */
export function EcosystemSpecsSection({
  catalogOperationCount,
  summary,
}: {
  readonly catalogOperationCount: number
  readonly summary?: LandingSummaryProjection | undefined
}): React.JSX.Element {
  const totalRuns = summary?.benchmarks.totalRuns ?? 48
  const fhirResources = summary?.counts.fhirResourceCount ?? 26

  const specRows: readonly SpecRow[] = [
    {
      metric: '6+',
      label: '模型与语音源',
      items: [
        { text: 'OpenAI-compatible' },
        { text: 'Anthropic' },
        { text: 'Gemini' },
        { text: '本地 pi / claude / codex CLI' },
        { text: '阿里云百炼实时语音' },
        { text: '确定性合成 Provider' },
      ],
      moreLabel: '配置指南',
      moreTo: '/docs/deployment',
    },
    {
      metric: String(catalogOperationCount),
      label: '受控操作与标准',
      items: [
        { text: `FHIR R5 (${fhirResources} 资源)`, to: '/architecture/fhir-and-commands' },
        { text: 'ICD-10 诊断目录', to: '/docs/data' },
        { text: '58 份离线指南', to: '/architecture/clinical-decision-support' },
        { text: 'CHS-DRG 3.0', to: '/architecture/drg-grouping' },
        { text: '11 模型门诊本体', to: '/ontology/models' },
        { text: '9 个岗位 CLI Skills', to: '/agent/operations' },
      ],
      moreLabel: '操作目录',
      moreTo: '/agent/operations',
    },
    {
      metric: '1 + 5',
      label: '病例包与评测集',
      items: [
        { text: '胸痛 PCI 黄金病例', to: '/docs/pci-demo' },
        { text: '5 例心肾专病包', to: '/docs/overview' },
        { text: 'T1 临床简报', to: '/agent/traces' },
        { text: 'T2 安全质控审计', to: '/agent/traces' },
        { text: 'T3 门诊闭环写入', to: '/agent/traces' },
        { text: 'U1/U2 工作台协同', to: '/agent/traces' },
      ],
      moreLabel: `${totalRuns} 次实测轨迹`,
      moreTo: '/agent/traces',
    },
  ]

  return (
    <div className="cm-eco-wrap" aria-label="核心特性与生态规格">
      <div className="cm-trust-grid">
        {TRUST_ANCHORS.map((anchor) => {
          const Icon = anchor.icon
          return (
            <div className="cm-trust-item" key={anchor.title}>
              <span aria-hidden="true" className="cm-trust-icon">
                <Icon size={16} />
              </span>
              <div className="cm-trust-copy">
                <span>{anchor.sub}</span>
                <strong>{anchor.title}</strong>
              </div>
            </div>
          )
        })}
      </div>

      <div className="cm-spec-matrix">
        {specRows.map(row => (
          <div className="cm-spec-row" key={row.label}>
            <div className="cm-spec-head">
              <strong>{row.metric}</strong>
              <span>{row.label}</span>
            </div>
            <div className="cm-spec-items">
              {row.items.map(item => (
                item.to !== undefined ? (
                  <PortalLink className="cm-spec-chip cm-spec-chip--link" key={item.text} to={item.to}>
                    {item.text}
                  </PortalLink>
                ) : (
                  <span className="cm-spec-chip" key={item.text}>{item.text}</span>
                )
              ))}
            </div>
            <PortalLink className="cm-spec-more" to={row.moreTo}>
              {row.moreLabel}
              <ArrowUpRight aria-hidden="true" size={13} />
            </PortalLink>
          </div>
        ))}
      </div>
    </div>
  )
}
