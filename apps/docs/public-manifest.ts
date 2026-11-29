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

export interface InteractivePortalPage {
  readonly route: string
  readonly title: string
  readonly nav: DocsNavSection | 'home'
  readonly group?: string
  readonly order: number
  readonly template:
    | 'landing'
    | 'docs-index'
    | 'workflows-outpatient'
    | 'ontology-objects'
    | 'ontology-actions'
    | 'ontology-models'
    | 'architecture-explorer'
    | 'ui-preview'
    | 'agent-overview'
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
    route: 'docs/roadmap.md',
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
    source: 'docs/glossaries/simulation/GLOSSARY.md',
    route: 'docs/glossary-simulation.md',
    title: '仿真与评测域词汇表',
    nav: 'docs',
    group: '多上下文领域词汇表',
    order: 12,
  },
  {
    source: 'docs/glossaries/system-agent/GLOSSARY.md',
    route: 'docs/glossary-system-agent.md',
    title: '系统与智能体协作词汇表',
    nav: 'docs',
    group: '多上下文领域词汇表',
    order: 13,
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
    group: '精选架构决策（Agent Notes）',
    order: 30,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-11-23-outpatient-initial-document-signing-order-gate.md',
    route: 'architecture/decisions/outpatient-order-gate.md',
    title: '门诊首版病历签署与主诊断开单门禁',
    nav: 'architecture',
    group: '精选架构决策（Agent Notes）',
    order: 31,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-10-20-registration-numbering-integrity.md',
    route: 'architecture/decisions/registration-numbering-integrity.md',
    title: '挂号编号与完整性边界',
    nav: 'architecture',
    group: '精选架构决策（Agent Notes）',
    order: 32,
  },
  {
    source: 'docs/decisions/implemented/feature/2026-08-25-encounter-completion-policy.md',
    route: 'architecture/decisions/encounter-completion-policy.md',
    title: '门诊七项完诊门禁策略',
    nav: 'architecture',
    group: '精选架构决策（Agent Notes）',
    order: 33,
  },
  {
    source: 'docs/decisions/implemented/architecture/2026-11-28-app-shell-rail-and-appearance-system.md',
    route: 'architecture/decisions/app-shell-rail-and-appearance.md',
    title: '多空间导航轨与自定义外观引擎',
    nav: 'architecture',
    group: '精选架构决策（Agent Notes）',
    order: 34,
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
  { route: 'docs/index.mdx', title: '文档指南总览', nav: 'docs', group: '快速认识 ClinMesh', order: 0, template: 'docs-index' },
  { route: 'workflows/index.mdx', title: '现场普通门诊工作流', nav: 'workflows', group: '医疗工作流', order: 0, template: 'workflows-outpatient' },
  { route: 'ontology/index.mdx', title: '业务对象浏览器（ObjectExplorer）', nav: 'ontology', group: '业务本体探索', order: 0, template: 'ontology-objects' },
  { route: 'ontology/actions.mdx', title: '业务动作演练场（ActionPlayground）', nav: 'ontology', group: '业务本体探索', order: 1, template: 'ontology-actions' },
  { route: 'ontology/models.mdx', title: '11 模型全景与映射索引', nav: 'ontology', group: '业务本体探索', order: 2, template: 'ontology-models' },
  { route: 'architecture/index.mdx', title: '交互式架构探索器', nav: 'architecture', group: '系统总览与边界', order: 0, template: 'architecture-explorer' },
  { route: 'ui/index.mdx', title: '真实 UI 组件画廊', nav: 'ui', group: '设计系统与规范', order: 0, template: 'ui-preview' },
  { route: 'agent/index.mdx', title: 'Agent 操作面与安全边界', nav: 'agent', group: '智能体协作与操作面', order: 0, template: 'agent-overview' },
]

export const FORBIDDEN_PUBLIC_PREFIXES: readonly string[] = [
  'docs/memory/',
  'docs/research/',
  'docs/postmortem/',
  'docs/decisions/proposed/',
  'docs/decisions/rejected/',
  'imaging-assets/',
  'pathology-assets/',
  'references/',
  '.data/',
  '.env',
  '.agents/',
  '.claude/',
  '.prototypes/',
]

export const FORBIDDEN_OUTPUT_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'OpenAI / API Secret Key', pattern: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub PAT', pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { label: 'Local Windows Absolute Path', pattern: /[A-Z]:\\(?:Users|Projects)\\/ },
  { label: 'Auth Secret Env Assignment', pattern: /CLINMESH_AUTH_SECRET\s*=\s*[^\s"'`]{8,}/ },
  { label: 'Internal Memory Path Leak', pattern: /docs\/memory\/dsh-integration\.md/ },
  { label: 'Simulation Truth Key Leak', pattern: /"(?:caseTruth|hiddenFact|hiddenFacts)"\s*:/ },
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
