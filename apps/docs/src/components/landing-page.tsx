import ArrowRight from 'kubai-icons-react/line/icons/arrow-right'
import type { LandingSummaryProjection } from '../../scripts/extractors/extract-landing-summary.ts'
import { ArchitecturePillarsSection } from './landing/architecture-pillars-section.tsx'
import { BenchmarkComparisonSection } from './landing/benchmark-comparison-section.tsx'
import { CartesiaLabSection } from './landing/cartesia-lab-section.tsx'
import { CasesAndUpdatesSection } from './landing/cases-and-updates-section.tsx'
import { EcosystemSpecsSection } from './landing/ecosystem-specs-section.tsx'
import { HospitalOsHubSection } from './landing/hospital-os-hub.tsx'
import { LANDING_FIXTURES } from './landing/landing-fixtures.ts'
import { LiveAppShowcase } from './landing/live-app-showcase.tsx'
import { LiveblocksCollaboration } from './landing/liveblocks-collaboration.tsx'
import { QuickstartSection } from './landing/quickstart-section.tsx'
import { ThesysClinicalShowcase } from './landing/thesys-clinical-showcase.tsx'
import { PortalLink } from './portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

export interface LandingMetrics {
  readonly objectCount: number
  readonly actionCount: number
  readonly ruleCount: number
  readonly catalogOperationCount: number
  readonly workspacePackageCount: number
  readonly publicDocCount: number
}

export type { LandingSummaryProjection }

export function LandingPage({
  meta,
  metrics,
  summary,
}: {
  readonly meta: PortalBuildMeta
  readonly metrics: LandingMetrics
  readonly summary?: LandingSummaryProjection | undefined
}): React.JSX.Element {
  const stats = [
    { value: '10', label: '类医院岗位' },
    { value: String(metrics.catalogOperationCount), label: '项 Agent 可调用操作' },
    { value: 'R5', label: 'FHIR 5.0.0 互操作' },
    { value: '100%', label: '合成数据' },
  ]

  return (
    <div className="cm-landing clinmesh-portal-stage">
      <a className="cm-skip-link visually-hidden" href="#try">跳到 Agent 任务试玩</a>

      {/* ElevenLabs：简洁大方的首屏 + 可直接上手的医疗 Agent 任务 */}
      <section className="cm-hero">
        <div aria-hidden="true" className="cm-hero-glow">
          <i className="cm-glow cm-glow--a" />
          <i className="cm-glow cm-glow--b" />
          <i className="cm-glow cm-glow--c" />
        </div>
        <PortalLink className="cm-announce" to="/docs/pci-demo">
          <span className="cm-announce-tag">新</span>
          胸痛 PCI 合成病例全流程可演示
          <ArrowRight aria-hidden="true" size={14} />
        </PortalLink>
        <h1>
          为医疗 Agent 打造的
          <br />
          虚拟公立医院
        </h1>
        <p className="cm-hero-sub">
          ClinMesh 是一套可运行的中国公立医院仿真 HIS。合成患者、10 类岗位与真实临床流程，让 Agent 像医生一样接诊、开单、协作——每一步都受医院规则约束，并能在同一病例上反复评测。
        </p>
        <div className="cm-hero-ctas">
          <a className="cm-pill cm-pill--dark cm-pill--lg" href="#try">实时体验工作台</a>
          <a className="cm-pill cm-pill--lg" href="#quickstart">本地快速上手</a>
          <PortalLink className="cm-pill cm-pill--lg" to="/docs/">阅读文档</PortalLink>
        </div>
        <LiveAppShowcase />
      </section>

      <section aria-label="覆盖的医院业务与生态规格" className="cm-strip">
        <p className="cm-strip-k">覆盖一家公立医院的核心业务链路</p>
        <div className="cm-marquee">
          <div className="cm-marquee-track">
            {[...LANDING_FIXTURES.departments, ...LANDING_FIXTURES.departments].map((name, i) => (
              <span aria-hidden={i >= LANDING_FIXTURES.departments.length} key={`${name}-${i}`}>{name}</span>
            ))}
          </div>
        </div>
        <dl className="cm-stats">
          {stats.map(s => (
            <div key={s.label}>
              <dt>{s.label}</dt>
              <dd>{s.value}</dd>
            </div>
          ))}
        </dl>
        <EcosystemSpecsSection catalogOperationCount={metrics.catalogOperationCount} summary={summary} />
      </section>

      {/* Liveblocks：多岗位与 Agent 同屏协作 */}
      <LiveblocksCollaboration />

      {/* PenguinHarness 灵感：多空间工作台与全院 18 项能力宫格 */}
      <HospitalOsHubSection />

      {/* Thesys：结构化临床数据与真实组件 */}
      <ThesysClinicalShowcase />

      {/* PenguinHarness 灵感：自建 Mock 对比 + 单一内核三支柱架构 */}
      <ArchitecturePillarsSection catalogOperationCount={metrics.catalogOperationCount} summary={summary} />

      {/* Cartesia + RSI：动态系统模型、持续自进化闭环示意与同病例双轨评测 */}
      <CartesiaLabSection catalogOperationCount={metrics.catalogOperationCount} />

      {/* PenguinHarness 灵感：基于 48 次真实脱敏运行的实测 Harness 基准对比 */}
      <BenchmarkComparisonSection benchmarks={summary?.benchmarks} />

      {/* PenguinHarness 灵感：典型合成演练场景轮播 + 已落地架构演进动态 */}
      <CasesAndUpdatesSection
        totalDecisions={summary?.counts.implementedDecisionCount}
        updates={summary?.recentUpdates}
      />

      {/* PenguinHarness 灵感：交互式本地快速上手向导 + 真实开源与文档入口 */}
      <QuickstartSection catalogOperationCount={metrics.catalogOperationCount} meta={meta} />

      <footer className="cm-footer" id="tech-footer">
        <div className="cm-footer-top">
          <div className="cm-footer-brand">
            <span className="cm-footer-logo">
              <span aria-hidden="true" className="cm-orb cm-orb--agent" />
              ClinMesh
            </span>
            <p>面向 Agent 的中国公立医院仿真 HIS，用于医疗智能体评测、产品验证与医疗信息系统研究。</p>
          </div>
          <nav aria-label="产品" className="cm-footer-col">
            <h2>产品</h2>
            <PortalLink to="/docs/overview">产品全景与架构概览</PortalLink>
            <PortalLink to="/workflows/">门诊工作流演练</PortalLink>
            <PortalLink to="/ui/">真实 UI 组件画廊</PortalLink>
            <PortalLink to="/docs/pci-demo">PCI 黄金病例演示</PortalLink>
          </nav>
          <nav aria-label="开发者" className="cm-footer-col">
            <h2>开发者</h2>
            <PortalLink to="/docs/">文档总览与研发指标</PortalLink>
            <PortalLink to="/architecture/">系统架构探索</PortalLink>
            <PortalLink to="/ontology/">业务本体</PortalLink>
            <PortalLink to="/agent/">Agent 操作面与 CLI</PortalLink>
            <PortalLink to="/agent/traces">实测评测瀑布流</PortalLink>
            <PortalLink to="/docs/deployment">本地部署指南</PortalLink>
          </nav>
          <div className="cm-footer-col">
            <h2>源文件</h2>
            <SourceLink label="GLOSSARY-MAP.md" meta={meta} path="GLOSSARY-MAP.md" />
            <SourceLink label="public-manifest.ts" meta={meta} path="apps/docs/public-manifest.ts" />
          </div>
        </div>
        <div className="cm-footer-bottom">
          <p>
            <strong>定位与数据合规声明</strong>
            本页所有病例、检验、示意影像与医保／DRG 金额均为确定性合成数据，仅用于展示产品能力，不用于真实临床诊疗、真实医保结算或真实患者信息存储。
          </p>
          <span className="cm-footer-ref">
            静态白名单投影 · 提交 <code>{meta.repositoryRef.slice(0, 12)}</code>
          </span>
        </div>
      </footer>
    </div>
  )
}
