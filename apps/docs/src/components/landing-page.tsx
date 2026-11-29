import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Link } from '@rspress/core/runtime'
import {
  ActivityIcon,
  ArrowRightIcon,
  BlocksIcon,
  BookOpenIcon,
  BotIcon,
  ComponentIcon,
  GitBranchIcon,
  LayersIcon,
  NetworkIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

export interface LandingMetrics {
  readonly objectCount: number
  readonly actionCount: number
  readonly ruleCount: number
  readonly catalogOperationCount: number
  readonly workspacePackageCount: number
  readonly publicDocCount: number
}

const VALUE_CARDS = [
  {
    icon: ActivityIcon,
    title: '可重复的中国公立医院仿真',
    body: '以 Workspace、Epoch、Virtual Time 与不可变合成病例组织全院业务交接，严格隔离隐藏 Case Truth，不接入真实患者与生产平台。',
    href: '/docs/overview',
    cta: '阅读产品定位',
  },
  {
    icon: NetworkIcon,
    title: 'Single Source 医疗业务本体',
    body: '兼容 Ontology Plus 11 模型套件并独立拆分 Implementation Binding：业务语义解耦于框架，真实操作元数据直接投影自 Operation Catalog。',
    href: '/ontology/',
    cta: '探索业务本体',
  },
  {
    icon: BotIcon,
    title: '人机双轨协作与受控操作面',
    body: '人类在 Web 工作台与内置 Clinician Assistant 原位协作，任务 Agent 经单岗位 Capability Grant 调用 CLI；高风险提交统一受同一 Clinical Risk Tier 门禁约束。',
    href: '/agent/',
    cta: '查看 Agent 边界',
  },
  {
    icon: ShieldCheckIcon,
    title: 'FHIR R5 只读互操作 + 显式 Command',
    body: 'FHIR R5 5.0.0 承担标准只读查询与版本历史，所有业务写入走带幂等键、expected version 与完整审计的共享 Command 内核。',
    href: '/architecture/',
    cta: '钻取系统架构',
  },
] as const

const EXPLORER_CARDS = [
  {
    icon: GitBranchIcon,
    badge: '一期主干演练',
    title: '现场普通门诊全链路工作流',
    desc: '按挂号员、分诊护士、门诊医生、收费员、药师与 LIS 泳道逐步推演，观察病历签署前置门禁、七项完诊门禁与未知支付恢复分支。',
    href: '/workflows/',
    action: '进入 WorkflowViewer',
  },
  {
    icon: LayersIcon,
    badge: '11 模型对象中心视图',
    title: '业务对象浏览器与动作演练场',
    desc: '以 Encounter、Registration、ClinicalDocument 等业务对象为中心串联属性、关联、规则、事件、岗位授权与真实 Zod 合同演练样例。',
    href: '/ontology/',
    action: '进入 ObjectExplorer',
  },
  {
    icon: ComponentIcon,
    badge: '零复制真实源码复用',
    title: '真实临床 UI 组件画廊',
    desc: '直接运行 @clinmesh/ui 与 @clinmesh/web 真实门诊门禁组件，支持亮/暗主题、状态切换与交互回调验证。',
    href: '/ui/',
    action: '进入 ComponentPreview',
  },
] as const

const ROLE_PATHS = [
  {
    role: '新加入开发者',
    goal: '15 分钟掌握项目定位、包拓扑、运行方式与首个入口',
    links: [
      { label: '产品与架构概览', to: '/docs/overview' },
      { label: '交互式架构探索器', to: '/architecture/' },
      { label: '部署与本地运行', to: '/docs/deployment' },
    ],
  },
  {
    role: '产品与临床协作人员',
    goal: '梳理门诊跨岗位交接、开单/完诊门禁规则与当前边界',
    links: [
      { label: '现场普通门诊工作流', to: '/workflows/' },
      { label: '医疗业务域与词表', to: '/docs/business' },
      { label: '演进路线图（Planned）', to: '/docs/roadmap' },
    ],
  },
  {
    role: '前端开发者',
    goal: '查找真实复用组件、临床设计 Token 与状态交互契约',
    links: [
      { label: '真实 UI 组件画廊', to: '/ui/' },
      { label: '临床 UI 设计合同', to: '/ui/design' },
      { label: '前端架构与包边界', to: '/architecture/frontend-architecture' },
    ],
  },
  {
    role: '后端与 Agent 维护者',
    goal: '从业务对象定位 Operation、前后置条件、源码与合同测试',
    links: [
      { label: '业务对象与绑定索引', to: '/ontology/' },
      { label: '操作演练场（合同校验）', to: '/ontology/actions' },
      { label: 'Agent 接入与工程规范', to: '/agent/' },
    ],
  },
] as const

export function LandingPage({
  meta,
  metrics,
}: {
  meta: PortalBuildMeta
  metrics: LandingMetrics
}): React.JSX.Element {
  return (
    <div className="clinmesh-portal-stage mx-auto max-w-6xl space-y-12 px-4 py-10 sm:px-6 lg:px-8">
      {/* Hero */}
      <section className="rounded-2xl border border-border bg-card p-6 sm:p-10">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>唯一事实源 · 多视图投影</Badge>
          <Badge variant="outline">FHIR R5 5.0.0</Badge>
          <Badge variant="secondary">合成医院仿真 · 非生产 HIS</Badge>
        </div>
        <h1 className="mt-4 text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
          ClinMesh 交互式系统蓝图与医疗业务本体门户
        </h1>
        <p className="mt-3 max-w-3xl text-base leading-relaxed text-muted-foreground">
          面向 Agent 的中国公立医院仿真 HIS 活文档门户。以仓库内的权威合同、多上下文领域词汇表与 11 模型业务本体为唯一事实源，自动投影为人类可点击、可演练、可直达源码的交互式系统蓝图。
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Link
            className="inline-flex items-center gap-1.5 rounded-md bg-brand px-4 py-2 text-sm font-medium text-brand-foreground transition-opacity hover:opacity-90"
            to="/workflows/"
          >
            立即演练现场普通门诊
            <ArrowRightIcon aria-hidden="true" className="size-4" />
          </Link>
          <Link
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to="/docs/"
          >
            <BookOpenIcon aria-hidden="true" className="size-4" />
            阅读完整文档指南
          </Link>
          <Link
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to="/ontology/"
          >
            <BlocksIcon aria-hidden="true" className="size-4" />
            浏览业务对象与本体
          </Link>
        </div>

        {/* Live deterministic metrics bar */}
        <dl className="mt-8 grid grid-cols-2 gap-3 border-t border-border pt-6 sm:grid-cols-3 lg:grid-cols-6">
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <dt className="text-xs text-muted-foreground">门诊核心对象（M1）</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-foreground">{metrics.objectCount}</dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <dt className="text-xs text-muted-foreground">门诊业务动作（M2）</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-foreground">{metrics.actionCount}</dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <dt className="text-xs text-muted-foreground">业务规则与门禁（M3）</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-foreground">{metrics.ruleCount}</dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <dt className="text-xs text-muted-foreground">权威 Operation Catalog</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-foreground">{metrics.catalogOperationCount}</dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <dt className="text-xs text-muted-foreground">Workspace 包/应用</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-foreground">{metrics.workspacePackageCount}</dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <dt className="text-xs text-muted-foreground">白名单公开权威文档</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-foreground">{metrics.publicDocCount}</dd>
          </div>
        </dl>
      </section>

      {/* Interactive Explorers */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-xl font-semibold text-foreground">核心交互式探索入口</h2>
            <p className="mt-1 text-sm text-muted-foreground">从可运行的工作流、对象关系图与真实临床组件直接理解系统，不再在零散 Markdown 中猜测事实。</p>
          </div>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {EXPLORER_CARDS.map(item => {
            const Icon = item.icon
            return (
              <Card className="flex flex-col justify-between transition-colors hover:border-info/60" key={item.href}>
                <CardHeader>
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="inline-flex size-8 items-center justify-center rounded-md bg-accent text-accent-foreground">
                      <Icon aria-hidden="true" className="size-4" />
                    </span>
                    <Badge variant="outline">{item.badge}</Badge>
                  </div>
                  <CardTitle className="text-base">{item.title}</CardTitle>
                  <CardDescription className="pt-1 text-xs leading-relaxed">{item.desc}</CardDescription>
                </CardHeader>
                <CardContent className="pt-0">
                  <Link className="inline-flex items-center gap-1 text-sm font-medium text-info hover:underline" to={item.href}>
                    {item.action}
                    <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                  </Link>
                </CardContent>
              </Card>
            )
          })}
        </div>
      </section>

      {/* Core Capabilities */}
      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-semibold text-foreground">系统设计支柱</h2>
          <p className="mt-1 text-sm text-muted-foreground">人类读者通过本门户探索，Coding Agent 直读仓内权威 Markdown、词表地图与本体文件，双方共享同一套契约。</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {VALUE_CARDS.map(item => {
            const Icon = item.icon
            return (
              <Card key={item.title}>
                <CardHeader className="pb-2">
                  <div className="flex items-center gap-2.5">
                    <Icon aria-hidden="true" className="size-4 text-info" />
                    <CardTitle className="text-base">{item.title}</CardTitle>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <p className="text-sm leading-relaxed text-muted-foreground">{item.body}</p>
                  <Link className="inline-flex items-center gap-1 text-xs font-medium text-info hover:underline" to={item.href}>
                    {item.cta}
                    <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                  </Link>
                </CardContent>
              </Card>
            )
          })}
        </div>
      </section>

      {/* Role-based reading paths */}
      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-semibold text-foreground">按角色快速开始</h2>
          <p className="mt-1 text-sm text-muted-foreground">选择你的角色，沿最短路径直达已核实文档、模型与源码。</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {ROLE_PATHS.map(card => (
            <Card key={card.role}>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">{card.role}</CardTitle>
                <CardDescription className="text-xs leading-relaxed">{card.goal}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-1.5 pt-1">
                {card.links.map(link => (
                  <div key={link.to}>
                    <Link className="inline-flex items-center gap-1 text-xs font-medium text-info hover:underline" to={link.to}>
                      <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
                      {link.label}
                    </Link>
                  </div>
                ))}
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      {/* Provenance footer strip */}
      <footer className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
        <span>
          静态白名单投影构建 · 源码引用已锁定提交 <code className="font-mono text-foreground">{meta.repositoryRef.slice(0, 12)}</code>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <SourceLink label="GLOSSARY-MAP.md" meta={meta} path="GLOSSARY-MAP.md" />
          <SourceLink label="apps/docs/public-manifest.ts" meta={meta} path="apps/docs/public-manifest.ts" />
        </div>
      </footer>
    </div>
  )
}
