import ArrowRight from 'kubai-icons-react/line/icons/arrow-right'
import Check from 'kubai-icons-react/line/icons/check'
import Minus from 'kubai-icons-react/line/icons/minus'
import type { LandingSummaryProjection } from '../../../scripts/extractors/extract-landing-summary.ts'
import { PortalLink } from '../portal/portal-link.tsx'

interface PillarCard {
  readonly id: string
  readonly nodeLabel: string
  readonly title: string
  readonly body: string
  readonly linkLabel: string
  readonly linkTo: string
}

const DIY_POINTS: readonly string[] = [
  '手写静态 JSON 假病例，无法跨科室流转',
  '无状态 Mock API，缺少并发锁与幂等回执',
  '没有开单门禁、过敏硬红线与收费/药房联动',
  '无法按统一审计轨迹复现越权与缺陷',
]

const CLINMESH_STACK_BARS = [6, 5, 4, 4, 3] as const

/**
 * PenguinHarness 式「开箱即用双栏对比」+「单一内核三支柱精简架构图」：
 * 左/右高反差说明“为什么不必自建医疗 Mock 脚手架”，下方一拖三树状结构直链核心架构文档。
 */
export function ArchitecturePillarsSection({
  catalogOperationCount,
  summary,
}: {
  readonly catalogOperationCount: number
  readonly summary?: LandingSummaryProjection | undefined
}): React.JSX.Element {
  const highRiskCount = summary?.counts.highRiskOperations ?? 140
  const ontologyObjectCount = summary?.counts.ontologyObjectCount ?? 14
  const fhirVersion = summary?.counts.fhirVersion ?? '5.0.0'

  const pillars: readonly PillarCard[] = [
    {
      id: 'command-fhir',
      nodeLabel: 'Command & FHIR R5',
      title: '单一真相与可恢复写入',
      body: `所有写入经共享 CommandExecutor 在单次 SQLite 短事务内原子落盘业务事实、幂等回执、expected version、审计与持久 Outbox；FHIR R5 ${fhirVersion} 专注只读互操作。`,
      linkLabel: '写入链路五维拆解',
      linkTo: '/architecture/mechanisms/command-pipeline',
    },
    {
      id: 'dual-agent',
      nodeLabel: 'Dual Agent Surface',
      title: '双入口受控 Agent 操作面',
      body: `内置 pi-durable + @ui-sdk/react 助手只读查询并经提案草稿协作，临床采纳与签批仅由医生在中栏完成；外部 clinmesh 单岗位短期 Grant CLI 共用 ${catalogOperationCount} 项操作契约，${highRiskCount} 项高危写操作按风险分级严格守门。`,
      linkLabel: '浏览 Operation 目录',
      linkTo: '/agent/operations',
    },
    {
      id: 'ontology-sim',
      nodeLabel: 'Ontology & Clean Sim',
      title: '解耦业务本体与洁净仿真',
      body: `以 Ontology Plus 11 模型沉淀 ${ontologyObjectCount} 个门诊业务对象与门禁规则，配合 Workspace/Epoch 一键重置与 Case Truth 单向隔离，确保每次评测起点一致。`,
      linkLabel: '探索业务本体与状态机',
      linkTo: '/ontology/',
    },
  ]

  const clinmeshPoints: readonly string[] = [
    '11 类岗位完整 Web 工作台 + 5 大应用空间',
    `${catalogOperationCount} 项受控操作 + 幂等/乐观锁/审计/Outbox`,
    '58 份离线指南、4 关口质控与 CHS-DRG 3.0 核定',
    '内置临床助手、10 个 CLI Skills 与洁净世代重放',
  ]

  return (
    <section className="cm-section" id="pillars">
      {/* 1. 开箱即用双栏对比（对照自建 Mock 脚手架） */}
      <header className="cm-section-head">
        <span className="cm-eyebrow">开箱即用底座</span>
        <h2>不必从零拼装假医院，<br />全院级设施已经搭好</h2>
        <p>
          普通 Agent 评测脚本只覆盖单轮问答；ClinMesh 把医院核心状态机、临床门禁、收费药房与审计底座全部一次性备齐。
        </p>
      </header>

      <div className="cm-compare-grid">
        <article className="cm-compare-card cm-compare-card--diy">
          <span className="cm-compare-kicker">自建医疗 Mock / 单轮脚手架</span>
          <div aria-hidden="true" className="cm-compare-visual cm-compare-visual--flat">
            <span className="cm-bar-single" />
          </div>
          <h3>每一块都要自己凑</h3>
          <p>病例数据、接口状态、门禁规则、费用联动与审计回放全靠临时脚本硬写。</p>
          <ul className="cm-compare-list">
            {DIY_POINTS.map(point => (
              <li key={point}>
                <Minus aria-hidden="true" size={14} />
                <span>{point}</span>
              </li>
            ))}
          </ul>
        </article>

        <article className="cm-compare-card cm-compare-card--ready">
          <span className="cm-compare-kicker">ClinMesh 仿真医院</span>
          <div aria-hidden="true" className="cm-compare-visual cm-compare-visual--stack">
            {CLINMESH_STACK_BARS.map((blocks, colIdx) => (
              <div className="cm-bar-col" key={`col-${colIdx}`}>
                {Array.from({ length: blocks }).map((_, rowIdx) => (
                  <i key={`b-${colIdx}-${rowIdx}`} />
                ))}
              </div>
            ))}
          </div>
          <h3>全院基础设施已就位</h3>
          <p>Web 工作台、统一 Command 内核、临床规则库、内置助手、CLI 与洁净世代重放一应俱全。</p>
          <ul className="cm-compare-list">
            {clinmeshPoints.map(point => (
              <li key={point}>
                <Check aria-hidden="true" size={14} />
                <span>{point}</span>
              </li>
            ))}
          </ul>
        </article>
      </div>

      {/* 2. 单一内核三支柱精简架构图 */}
      <div className="cm-pillars-block">
        <header className="cm-section-head cm-section-head--compact">
          <span className="cm-eyebrow">精简内核架构</span>
          <h2>多种入口，一套医院内核</h2>
          <p>所有界面、内置助手与任务 CLI 共享同一业务真相与权限边界，绝不复制第二套状态机。</p>
        </header>

        <div className="cm-tree-diagram">
          <div className="cm-tree-root">
            <span aria-hidden="true" className="cm-orb cm-orb--agent" />
            <span>ClinMesh 单一医院内核（Hono · SQLite · Modular Monolith）</span>
          </div>
          <svg aria-hidden="true" className="cm-tree-connectors" preserveAspectRatio="none" viewBox="0 0 900 58">
            <path d="M450 0 C450 28, 150 22, 150 56" fill="none" />
            <path d="M450 0 L450 56" fill="none" />
            <path d="M450 0 C450 28, 750 22, 750 56" fill="none" />
          </svg>
          <div className="cm-pillar-grid">
            {pillars.map(pillar => (
              <article className="cm-pillar-card" key={pillar.id}>
                <span className="cm-pillar-pill">{pillar.nodeLabel}</span>
                <h3>{pillar.title}</h3>
                <p>{pillar.body}</p>
                <PortalLink className="cm-pillar-link" to={pillar.linkTo}>
                  {pillar.linkLabel}
                  <ArrowRight aria-hidden="true" size={14} />
                </PortalLink>
              </article>
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}
