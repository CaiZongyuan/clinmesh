export type DocsNavSection = 'docs' | 'workflows' | 'ontology' | 'architecture' | 'ui' | 'agent'

export interface PublicDocPage {
  readonly source: string
  readonly route: string
  readonly title: string
  readonly nav: DocsNavSection
  readonly group: string
  readonly order: number
  readonly status?: 'implemented' | 'planned'
  readonly sourceAliases?: readonly string[]
}

export type InteractiveTemplateId =
  | 'landing'
  | 'live-sandbox'
  | 'docs-system-map'
  | 'entity-hub'
  | 'glossary-directory'
  | 'workflows-blueprint'
  | 'ontology-objects'
  | 'ontology-actions'
  | 'ontology-models'
  | 'architecture-layered'
  | 'mechanism-command-pipeline'
  | 'decisions-timeline'
  | 'ui-storybook'
  | 'agent-overview'
  | 'operations-reference'
  | 'agent-traces'

export interface InteractivePortalPage {
  readonly route: string
  readonly title: string
  readonly nav: DocsNavSection | 'home'
  readonly group?: string
  readonly order: number
  readonly template: InteractiveTemplateId
  /** Wide interactive Projection Views disable the right outline column and widen content width. */
  readonly wide?: boolean
}

/**
 * 显式公开白名单：只有列入此处的文件才会投影到 `apps/docs/.generated` 并进入公开构建产物与搜索索引。
 * 任何 `docs/memory/`、`docs/research/`、`docs/postmortem/`、`proposed` 提案或仿真私有事实严禁列入。
 */
export const PUBLIC_DOC_PAGES: readonly PublicDocPage[] = [
  // 文档指南 (/docs/)
  {
    source: 'docs/PRODUCT.md',
    route: 'docs/overview.md',
    title: '产品定位与架构概览',
    nav: 'docs',
    group: '快速认识 ClinMesh',
    order: 1,
  },
  {
    source: 'docs/BUSINESS.md',
    route: 'docs/business.md',
    title: '医疗业务域与本体入口',
    nav: 'docs',
    group: '快速认识 ClinMesh',
    order: 2,
  },
  {
    source: 'docs/DATA.md',
    route: 'docs/data.md',
    title: '数据来源、素材与隐私边界',
    nav: 'docs',
    group: '快速认识 ClinMesh',
    order: 3,
  },
  {
    source: 'docs/ROADMAP.md',
    route: 'docs/roadmap.mdx',
    title: '演进路线图（Planned）',
    nav: 'docs',
    group: '快速认识 ClinMesh',
    order: 4,
    status: 'planned',
  },
  {
    source: 'GLOSSARY-MAP.md',
    route: 'docs/glossary-map.md',
    title: '领域词表上下文地图',
    nav: 'docs',
    group: '多上下文领域词汇表',
    order: 10,
  },
  {
    source: 'docs/glossaries/clinical-his/GLOSSARY.md',
    route: 'docs/glossary-clinical-his.md',
    title: '医院业务域词汇表',
    nav: 'docs',
    group: '多上下文领域词汇表',
    order: 11,
  },
  {
    source: 'docs/glossaries/data-governance/GLOSSARY.md',
    route: 'docs/glossary-data-governance.md',
    title: '数据资产与治理域词汇表',
    nav: 'docs',
    group: '多上下文领域词汇表',
    order: 12,
  },
  {
    source: 'docs/glossaries/simulation/GLOSSARY.md',
    route: 'docs/glossary-simulation.md',
    title: '仿真与评测域词汇表',
    nav: 'docs',
    group: '多上下文领域词汇表',
    order: 13,
  },
  {
    source: 'docs/glossaries/system-agent/GLOSSARY.md',
    route: 'docs/glossary-system-agent.md',
    title: '系统与智能体协作词汇表',
    nav: 'docs',
    group: '多上下文领域词汇表',
    order: 14,
  },
  {
    source: 'docs/guides/feature-map.md',
    route: 'docs/feature-map.md',
    title: 'Preview 功能地图（Feature Map）',
    nav: 'docs',
    group: '运行与操作手册',
    order: 18,
  },
  {
    source: 'docs/guides/role-playbooks.md',
    route: 'docs/role-playbooks.md',
    title: '十个职工岗位与患者操作手册',
    nav: 'docs',
    group: '运行与操作手册',
    order: 19,
  },
  {
    source: 'docs/guides/deployment.md',
    route: 'docs/deployment.md',
    title: '部署与运行指南',
    nav: 'docs',
    group: '运行与操作手册',
    order: 20,
  },
  {
    source: 'docs/guides/pci-demo.md',
    route: 'docs/pci-demo.md',
    title: 'PCI 黄金病例演示',
    nav: 'docs',
    group: '运行与操作手册',
    order: 21,
  },
  {
    source: 'docs/guides/imaging.md',
    route: 'docs/imaging.md',
    title: '影像检查使用指南',
    nav: 'docs',
    group: '运行与操作手册',
    order: 22,
  },
  {
    source: 'docs/guides/pathology.md',
    route: 'docs/pathology.md',
    title: '病理切片会诊使用指南',
    nav: 'docs',
    group: '运行与操作手册',
    order: 23,
  },
  {
    source: 'docs/guides/disease-pack-authoring.md',
    route: 'docs/disease-pack-authoring.md',
    title: '专病包制作手册',
    nav: 'docs',
    group: '运行与操作手册',
    order: 24,
  },
  {
    source: 'docs/guides/integration-assessment.md',
    route: 'docs/integration-assessment.md',
    title: '院内接入评估清单与只读探测指南',
    nav: 'docs',
    group: '运行与操作手册',
    order: 25,
  },
  {
    source: 'docs/engineering/agent-development.md',
    route: 'docs/agent-development.md',
    title: 'Agent 工程开发规范',
    nav: 'docs',
    group: '工程协作与验证',
    order: 30,
  },
  {
    source: 'docs/TESTING.md',
    route: 'docs/testing.md',
    title: '测试策略与验证门禁',
    nav: 'docs',
    group: '工程协作与验证',
    order: 31,
  },

  // 系统架构 (/architecture/)
  {
    source: 'docs/ARCHITECTURE.md',
    route: 'architecture/overview.md',
    title: '系统架构任务路由',
    nav: 'architecture',
    group: '系统总览与边界',
    order: 1,
  },
  {
    source: 'docs/architecture/system.md',
    route: 'architecture/system.md',
    title: '系统范围与拓扑',
    nav: 'architecture',
    group: '系统总览与边界',
    order: 2,
  },
  {
    source: 'docs/architecture/fhir-and-commands.md',
    route: 'architecture/fhir-and-commands.md',
    title: 'FHIR 与 Command 合同',
    nav: 'architecture',
    group: '系统总览与边界',
    order: 3,
  },
  {
    source: 'docs/architecture/frontend-architecture.md',
    route: 'architecture/frontend-architecture.md',
    title: '前端架构与包边界',
    nav: 'architecture',
    group: '系统总览与边界',
    order: 4,
  },
  {
    source: 'docs/architecture/clinical-workflows.md',
    route: 'architecture/clinical-workflows.md',
    title: '临床业务流程总览',
    nav: 'architecture',
    group: '临床业务子域合同',
    order: 10,
  },
  {
    source: 'docs/architecture/outpatient-workflows.md',
    route: 'architecture/outpatient-workflows.md',
    title: '门诊业务流程',
    nav: 'architecture',
    group: '临床业务子域合同',
    order: 11,
  },
  {
    source: 'docs/architecture/inpatient-workflows.md',
    route: 'architecture/inpatient-workflows.md',
    title: '住院与手术流程',
    nav: 'architecture',
    group: '临床业务子域合同',
    order: 12,
  },
  {
    source: 'docs/architecture/orders-and-pharmacy.md',
    route: 'architecture/orders-and-pharmacy.md',
    title: '处方、医嘱与药事',
    nav: 'architecture',
    group: '临床业务子域合同',
    order: 13,
  },
  {
    source: 'docs/architecture/examinations-and-reports.md',
    route: 'architecture/examinations-and-reports.md',
    title: '检验、检查与报告',
    nav: 'architecture',
    group: '临床业务子域合同',
    order: 14,
  },
  {
    source: 'docs/architecture/billing-and-insurance.md',
    route: 'architecture/billing-and-insurance.md',
    title: '收费、结算与医保',
    nav: 'architecture',
    group: '临床业务子域合同',
    order: 15,
  },
  {
    source: 'docs/architecture/clinical-decision-support.md',
    route: 'architecture/clinical-decision-support.md',
    title: '临床决策支持与质控',
    nav: 'architecture',
    group: '临床业务子域合同',
    order: 16,
  },
  {
    source: 'docs/architecture/drg-grouping.md',
    route: 'architecture/drg-grouping.md',
    title: 'CHS-DRG 条件分组',
    nav: 'architecture',
    group: '数据、仿真与可靠性',
    order: 20,
  },
  {
    source: 'docs/architecture/drg-reference-storage.md',
    route: 'architecture/drg-reference-storage.md',
    title: 'DRG 离线储存合同',
    nav: 'architecture',
    group: '数据、仿真与可靠性',
    order: 21,
  },
  {
    source: 'docs/architecture/storage.md',
    route: 'architecture/storage.md',
    title: '存储、事务与 Outbox',
    nav: 'architecture',
    group: '数据、仿真与可靠性',
    order: 22,
  },
  {
    source: 'docs/architecture/simulation.md',
    route: 'architecture/simulation.md',
    title: '仿真、病例与素材',
    nav: 'architecture',
    group: '数据、仿真与可靠性',
    order: 23,
  },
  {
    source: 'docs/architecture/security-and-reliability.md',
    route: 'architecture/security-and-reliability.md',
    title: '安全、审计与可靠性',
    nav: 'architecture',
    group: '数据、仿真与可靠性',
    order: 24,
  },

  // 白名单精选 implemented Agent Notes
  {
    source: 'docs/decisions/implemented/architecture/2026-11-29-interactive-docs-ontology-portal.md',
    route: 'architecture/decisions/interactive-docs-ontology-portal.md',
    title: '唯一事实源、多上下文词表与交互门户架构',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 30,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-11-23-outpatient-initial-document-signing-order-gate.md',
    route: 'architecture/decisions/outpatient-order-gate.md',
    title: '门诊首版病历签署与主诊断开单门禁',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 31,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-10-20-registration-numbering-integrity.md',
    route: 'architecture/decisions/registration-numbering-integrity.md',
    title: '挂号编号与完整性边界',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 32,
  },
  {
    source: 'docs/decisions/implemented/feature/2026-08-25-encounter-completion-policy.md',
    route: 'architecture/decisions/encounter-completion-policy.md',
    title: '门诊七项完诊门禁策略',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 33,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-11-28-app-shell-rail-and-appearance-system.md',
    route: 'architecture/decisions/app-shell-rail-and-appearance.md',
    title: '多空间导航轨与自定义外观引擎',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 34,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-11-29-interactive-product-landing-page.md',
    route: 'architecture/decisions/interactive-product-landing-page.md',
    title: '面向业务与医院方的交互式产品 Landing Page 架构',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 35,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md',
    route: 'architecture/decisions/modular-monolith-boundaries-and-package-loading.md',
    title: '模块化单体垂直边界、表所有权与双轨包装配',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 36,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md',
    route: 'architecture/decisions/data-foundation-and-golden-case-governance.md',
    title: '统一数据底座、治理湖仓、黄金病例与离仓分发',
    nav: 'architecture',
    group: '架构决策（Agent Notes）',
    order: 37,
  },

  // UI 与组件 (/ui/)
  {
    source: 'docs/DESIGN.md',
    route: 'ui/design.md',
    title: '临床 UI 设计合同',
    nav: 'ui',
    group: '设计系统与规范',
    order: 10,
  },

  // Agent 与操作面 (/agent/)
  {
    source: 'docs/guides/agent-capabilities.md',
    route: 'agent/capabilities.md',
    title: 'Agent 操作与反馈指南',
    nav: 'agent',
    group: '智能体协作与操作面',
    order: 10,
  },
  {
    source: 'docs/architecture/agent-integration.md',
    route: 'agent/integration.md',
    title: 'Agent 接入与能力边界',
    nav: 'agent',
    group: '智能体协作与操作面',
    order: 11,
  },
]

export const INTERACTIVE_PORTAL_PAGES: readonly InteractivePortalPage[] = [
  { route: 'index.mdx', title: 'ClinMesh', nav: 'home', order: 0, template: 'landing' },
  { route: 'sandbox/index.mdx', title: 'ClinMesh 实时交互沙箱', nav: 'home', order: 1, template: 'live-sandbox' },
  { route: 'docs/index.mdx', title: '系统地图与文档入口', nav: 'docs', group: '快速认识 ClinMesh', order: 0, template: 'docs-system-map', wide: true },
  { route: 'docs/entities.mdx', title: '统一实体枢纽与反链', nav: 'docs', group: '快速认识 ClinMesh', order: 5, template: 'entity-hub', wide: true },
  { route: 'docs/glossary.mdx', title: '四上下文词典索引', nav: 'docs', group: '多上下文领域词汇表', order: 9, template: 'glossary-directory', wide: true },
  { route: 'workflows/index.mdx', title: '现场普通门诊服务蓝图', nav: 'workflows', group: '医疗工作流', order: 0, template: 'workflows-blueprint', wide: true },
  { route: 'ontology/index.mdx', title: '业务对象与生命周期状态机', nav: 'ontology', group: '业务本体探索', order: 0, template: 'ontology-objects', wide: true },
  { route: 'ontology/actions.mdx', title: '业务动作演练场（ActionPlayground）', nav: 'ontology', group: '业务本体探索', order: 1, template: 'ontology-actions', wide: true },
  { route: 'ontology/models.mdx', title: '11 模型全景与映射索引', nav: 'ontology', group: '业务本体探索', order: 2, template: 'ontology-models', wide: true },
  { route: 'architecture/index.mdx', title: '分层架构剖面与边界校验', nav: 'architecture', group: '系统总览与边界', order: 0, template: 'architecture-layered', wide: true },
  { route: 'architecture/mechanisms/command-pipeline.mdx', title: '受控 Command 机制五维拆解', nav: 'architecture', group: '数据、仿真与可靠性', order: 19, template: 'mechanism-command-pipeline', wide: true },
  { route: 'architecture/decisions/index.mdx', title: '架构决策演进时间线（ADR）', nav: 'architecture', group: '架构决策（Agent Notes）', order: 29, template: 'decisions-timeline', wide: true },
  { route: 'ui/index.mdx', title: '组件交互工作台（Storybook）', nav: 'ui', group: '设计系统与规范', order: 0, template: 'ui-storybook', wide: true },
  { route: 'agent/index.mdx', title: 'Agent 操作面与安全边界', nav: 'agent', group: '智能体协作与操作面', order: 0, template: 'agent-overview', wide: true },
  { route: 'agent/operations.mdx', title: 'HIS Operation 分面树目录', nav: 'agent', group: '智能体协作与操作面', order: 1, template: 'operations-reference', wide: true },
  { route: 'agent/traces.mdx', title: 'Agent 评测轨迹瀑布分析', nav: 'agent', group: '智能体协作与操作面', order: 2, template: 'agent-traces', wide: true },
]

/**
 * 显式公开的受控提取数据源（非整文件直投，须经对应 extractor 过滤/脱敏）：
 * - `docs/decisions/implemented/`：仅投影已落地 Agent Notes，`proposed/` 与 `rejected/` 严禁进入。
 * - `docs/benchmarks/agent-harness/results/latest.json`：经脱敏器剥离模型回复原文与隐藏病例真值后投影。
 */
export const SANITIZED_PUBLIC_DATA_SOURCES = {
  implementedDecisionsDir: 'docs/decisions/implemented',
  benchmarkResultsFile: 'docs/benchmarks/agent-harness/results/latest.json',
} as const

export const FORBIDDEN_PUBLIC_PREFIXES: readonly string[] = [
  'docs/memory/',
  'docs/research/',
  'docs/postmortem/',
  'docs/decisions/proposed/',
  'docs/decisions/rejected/',
  'data/',
  'imaging-assets/',
  'pathology-assets/',
  'references/',
  '.data/',
  '.env',
  '.agents/',
  '.claude/',
  '.prototypes/',
]

/**
 * 除 `FORBIDDEN_PUBLIC_PREFIXES` 之外，在 Rspress `search_index` 与静态产物目录中
 * 同样禁止直出或索引的私有基准源路径（公开门户仅消费经脱敏器投影后的 `/agent/traces`）。
 */
export const FORBIDDEN_SEARCH_INDEX_EXTRA_PREFIXES: readonly string[] = [
  'docs/benchmarks/',
  'benchmarks/',
]

export const FORBIDDEN_DIST_DIRS: readonly string[] = [
  'memory',
  'research',
  'postmortem',
  'benchmarks',
  'decisions/proposed',
  'decisions/rejected',
  'data',
  'imaging-assets',
  'pathology-assets',
  'references',
  '.data',
  '.agents',
  '.claude',
  '.prototypes',
  'prototype',
]

export const FORBIDDEN_OUTPUT_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'OpenAI / API Secret Key', pattern: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub PAT', pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { label: 'Local Windows Absolute Path', pattern: /[A-Z]:\\(?:Users|Projects)\\/ },
  { label: 'Auth Secret Env Assignment', pattern: /CLINMESH_AUTH_SECRET\s*=\s*[^\s"'`]{8,}/ },
  { label: 'Internal Memory Path Leak', pattern: /docs\/memory\/dsh-integration\.md/ },
  { label: 'Simulation Truth Key Leak', pattern: /"(?:caseTruth|hiddenFact|hiddenFacts)"\s*:/ },
  { label: 'Unsanitized Benchmark Raw Answer Leak', pattern: /"(?:finalAnswerFull|finalAnswerPreview|humanEditedBeforeValue|humanEditedAfterValue|humanEditedAfterUndoValue)"\s*:/ },
  { label: 'Unsanitized Benchmark Human Edit Literal Leak', pattern: /手改主诉：近一周起身头晕发黑（医生手录切勿覆写）/ },
]

export function isForbiddenPublicSource(repoRelativePath: string): boolean {
  const normalized = repoRelativePath.replaceAll('\\', '/').replace(/^\.\//, '')
  return FORBIDDEN_PUBLIC_PREFIXES.some(prefix => normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix))
}

export function routeToUrlPath(route: string): string {
  const withoutExt = route.replace(/\.(?:md|mdx)$/, '')
  if (withoutExt === 'index') return '/'
  if (withoutExt.endsWith('/index')) return `/${withoutExt.slice(0, -'/index'.length)}/`
  return `/${withoutExt}`
}
