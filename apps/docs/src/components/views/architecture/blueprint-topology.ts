import type {
  ArchitectureLayerId,
  ArchitectureLayeredProjection,
  ArchitectureModuleNode,
} from '../../../../scripts/extractors/extract-architecture.ts'
import { PORTAL_ROUTES } from '../../../lib/portal-routes.ts'

export interface BlueprintNode {
  readonly id: string
  readonly layerId: ArchitectureLayerId
  readonly title: string
  readonly subtitle: string
  readonly moduleRef: string
  readonly status: 'implemented' | 'planned'
  readonly badge: string
  readonly summary: string
  readonly sourcePath: string
  readonly docRoute?: string
}

export interface BlueprintEdge {
  readonly from: string
  readonly to: string
  readonly label: string
  readonly kind: 'workspace' | 'runtime' | 'planned'
}

export function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN')
}

export function formatLoc(lines: number): string {
  if (lines >= 10_000) return `${(lines / 1000).toFixed(1)}k 行`
  return `${lines.toLocaleString('zh-CN')} 行`
}

export function buildBlueprintNodes(data: ArchitectureLayeredProjection): readonly BlueprintNode[] {
  const byId = new Map<string, ArchitectureModuleNode>(data.modules.map(mod => [mod.id, mod]))
  const ownerMap = new Map<string, number>(data.handlerOwnerCounts.map(item => [item.owner, item.count]))

  const web = byId.get('apps/web')
  const cli = byId.get('apps/cli')
  const docs = byId.get('apps/docs')
  const ui = byId.get('packages/ui')
  const core = byId.get('packages/core')
  const ontology = byId.get('packages/ontology')
  const contracts = byId.get('packages/contracts')

  const workflowOps = ownerMap.get('WorkflowService') ?? 0
  const inpatientOps = ownerMap.get('InpatientService') ?? 0
  const insuranceOps = ownerMap.get('InsuranceService') ?? 0

  return [
    // L1: Client & Portals
    {
      id: 'apps/web',
      layerId: 'L1',
      title: 'apps/web',
      subtitle: 'React 19 多空间临床工作台',
      moduleRef: 'apps/web',
      status: 'implemented',
      badge: `${web?.sourceFiles ?? 0} 文件`,
      summary: web?.summary ?? '多空间医院工作台',
      sourcePath: 'apps/web/package.json',
      docRoute: '/architecture/frontend-architecture',
    },
    {
      id: 'apps/cli',
      layerId: 'L1',
      title: 'apps/cli',
      subtitle: `clinmesh CLI · ${data.stats.cliSkillCount} Skills`,
      moduleRef: 'apps/cli',
      status: 'implemented',
      badge: `${cli?.sourceFiles ?? 0} 文件`,
      summary: cli?.summary ?? 'Catalog 驱动 CLI',
      sourcePath: 'apps/cli/package.json',
      docRoute: '/agent/capabilities',
    },
    {
      id: 'apps/docs',
      layerId: 'L1',
      title: 'apps/docs',
      subtitle: 'Rspress 交互式文档门户',
      moduleRef: 'apps/docs',
      status: 'implemented',
      badge: `${docs?.sourceFiles ?? 0} 文件`,
      summary: docs?.summary ?? '静态交互式文档门户',
      sourcePath: 'apps/docs/package.json',
      docRoute: '/architecture/decisions/interactive-docs-ontology-portal',
    },

    // L2: Protocol & Operation Surfaces
    {
      id: 'surface/his-sim',
      layerId: 'L2',
      title: '/api/his/v1 · /api/sim/v1',
      subtitle: `${data.stats.operationCount} 项显式业务 Command/Query`,
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: '业务权威入口',
      summary: '全部门诊/住院业务查询、草稿、预览与 Command 写入口，逐条登记于 hisOperationCatalog 并受路由覆盖测试门禁守护。',
      sourcePath: 'apps/server/src/app.ts',
      docRoute: '/architecture/fhir-and-commands',
    },
    {
      id: 'surface/fhir',
      layerId: 'L2',
      title: '/fhir/R5/*',
      subtitle: `R5 ${data.stats.fhirVersion} 只读互操作面`,
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: `${data.stats.fhirResourceCount} 资源`,
      summary: '仅声明真实实现的 read/vread/history-instance 与白名单 search-type；通用 PUT/POST 明确拒绝并指引业务 Command。',
      sourcePath: 'apps/server/src/fhir/capabilities.ts',
      docRoute: '/architecture/fhir-and-commands',
    },
    {
      id: 'surface/agent-voice',
      layerId: 'L2',
      title: '/api/agents/* · /api/voice/*',
      subtitle: 'pi-durable SSE + 百炼 STT/TTS',
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: 'SSE / WS',
      summary: '承载内置临床助手会话快照流（仅提案、非临床偏好确认）、UI 桥接回传（data-agent-responsibility 仅人工）与百炼实时语音转写/朗读；临床正式写入经中栏核对签批后汇入 HIS Command。',
      sourcePath: 'apps/server/src/http/agent-session-routes.ts',
      docRoute: '/agent/integration',
    },
    {
      id: 'surface/agent-grant',
      layerId: 'L2',
      title: '/api/agent/v1/*',
      subtitle: '单岗位短期 Capability Grant',
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: 'CLI 授权控制面',
      summary: '管理 Agent Client 与短期 Grant，SQLite 仅存 token SHA-256；绑定 Workspace/Epoch/Role 与 Catalog Hash。',
      sourcePath: 'apps/server/src/app.ts',
      docRoute: '/agent/integration',
    },
    {
      id: 'planned/stateless-mcp',
      layerId: 'L2',
      title: '2026 Stateless MCP',
      subtitle: '渐进式无状态远程 MCP 门面',
      moduleRef: 'planned/stateless-mcp',
      status: 'planned',
      badge: 'Planned',
      summary: '路线图规划：复用同一 hisOperationCatalog 的 3 元工具无状态远程 MCP 投影，当前分支未发布 `/mcp` 端点。',
      sourcePath: 'docs/ROADMAP.md',
      docRoute: PORTAL_ROUTES.roadmap,
    },

    // L3: Shared Core & Contracts
    {
      id: 'packages/ui',
      layerId: 'L3',
      title: 'packages/ui',
      subtitle: '@ui-sdk/react 原语 + 主题引擎',
      moduleRef: 'packages/ui',
      status: 'implemented',
      badge: '0 业务依赖',
      summary: ui?.summary ?? '独立 UI 原语',
      sourcePath: 'packages/ui/package.json',
      docRoute: '/ui/design',
    },
    {
      id: 'packages/core',
      layerId: 'L3',
      title: 'packages/core',
      subtitle: `无平台领域纯函数 · ${core?.exportCount ?? 0} 子路径`,
      moduleRef: 'packages/core',
      status: 'implemented',
      badge: '→ contracts',
      summary: core?.summary ?? '无平台纯函数',
      sourcePath: 'packages/core/package.json',
      docRoute: '/architecture/clinical-decision-support',
    },
    {
      id: 'packages/ontology',
      layerId: 'L3',
      title: 'packages/ontology',
      subtitle: '11 模型解析 · 双层校验与投影',
      moduleRef: 'packages/ontology',
      status: 'implemented',
      badge: '→ contracts',
      summary: ontology?.summary ?? '业务本体包',
      sourcePath: 'packages/ontology/package.json',
      docRoute: PORTAL_ROUTES.ontology,
    },
    {
      id: 'packages/contracts',
      layerId: 'L3',
      title: 'packages/contracts',
      subtitle: `Zod + ${data.stats.operationCount} Ops · ${contracts?.exportCount ?? 0} 子路径`,
      moduleRef: 'packages/contracts',
      status: 'implemented',
      badge: '0 平台依赖',
      summary: contracts?.summary ?? '最底层契约包',
      sourcePath: 'packages/contracts/package.json',
      docRoute: '/architecture/fhir-and-commands',
    },
    {
      id: 'planned/hospital-wide-ontology',
      layerId: 'L3',
      title: '全院业务本体扩展',
      subtitle: '住院 · 手术 · DRG 专病插件',
      moduleRef: 'planned/hospital-wide-ontology',
      status: 'planned',
      badge: 'Planned',
      summary: '路线图规划：将当前现场普通门诊 11 模型本体切片平滑扩展至住院、手术与医保 DRG 全院业务域。',
      sourcePath: 'docs/ROADMAP.md',
      docRoute: PORTAL_ROUTES.roadmap,
    },

    // L4: Runtime Engines & Command Boundary
    {
      id: 'engine/identity',
      layerId: 'L4',
      title: 'IdentityService',
      subtitle: 'Better Auth · Origin CSRF · Grant',
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: '信任边界',
      summary: '统一解析人类十岗位会话与 Agent 短期 Grant，每条 HIS 写路由强制 assertTrustedMutation 校验 Origin。',
      sourcePath: 'apps/server/src/modules/identity/application/identity-service.ts',
      docRoute: '/architecture/security-and-reliability',
    },
    {
      id: 'engine/command-executor',
      layerId: 'L4',
      title: 'CommandExecutor',
      subtitle: 'BEGIN IMMEDIATE · 幂等回执 · 审计',
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: '原子事务核',
      summary: '把全部业务写入封装在 <1s 单写者短事务内，统一处理 expectedVersions、幂等回执重放、AuditEvent 与 Action Trace。',
      sourcePath: 'apps/server/src/kernel/command-executor.ts',
      docRoute: '/architecture/fhir-and-commands',
    },
    {
      id: 'engine/services',
      layerId: 'L4',
      title: 'Workflow + Inpatient Services',
      subtitle: `门诊 ${workflowOps} ops · 住院 ${inpatientOps} ops · 医保 ${insuranceOps} ops`,
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: '领域应用层',
      summary: 'WorkflowService 协同门诊专项服务与 InpatientService、InsuranceService，承载全部临床状态机与业务不变量。',
      sourcePath: 'apps/server/src/modules/outpatient/application/outpatient-service.ts',
      docRoute: '/architecture/system',
    },
    {
      id: 'engine/pi-durable-outbox',
      layerId: 'L4',
      title: 'pi-durable + OutboxDispatcher',
      subtitle: '持久化助手任务 · 租约异步调度',
      moduleRef: 'apps/server',
      status: 'implemented',
      badge: '异步与智能体',
      summary: '同进程运行双智能体 Park/Signal 挂起与持久 outbox 租约调度，进程重启可从 SQLite 无损恢复。',
      sourcePath: 'apps/server/src/modules/agent-runtime/application/agent-session-service.ts',
      docRoute: '/agent/integration',
    },

    // L5: Persistence & Simulation Infrastructure
    {
      id: 'store/operational-sqlite',
      layerId: 'L5',
      title: 'Operational SQLite',
      subtitle: `WAL 单写入者 · ${data.stats.migrationCount} 份迁移`,
      moduleRef: 'store/operational-sqlite',
      status: 'implemented',
      badge: '主业务真源',
      summary: '单文件承载 FHIR Resource Store、HIS 领域表、幂等回执、审计日志、pi-durable 会话与持久 outbox。',
      sourcePath: 'apps/server/src/infrastructure/sqlite/database.ts',
      docRoute: '/architecture/storage',
    },
    {
      id: 'store/reference-guideline-sqlite',
      layerId: 'L5',
      title: 'Reference & Guideline SQLite',
      subtitle: 'ICD-10 / 药品 / WS/T 886 / 临床指南库',
      moduleRef: 'store/reference-guideline-sqlite',
      status: 'implemented',
      badge: '全局只读',
      summary: '独立只读参考目录库与临床指南全文检索库（FTS 分页），不复制进 operational SQLite，保持运行期离线可用。',
      sourcePath: 'apps/server/src/modules/hospital-catalog/application/reference-data-service.ts',
      docRoute: '/docs/data',
    },
    {
      id: 'docs/ontology/outpatient',
      layerId: 'L5',
      title: 'docs/ontology/outpatient',
      subtitle: '11 模型普通门诊 YAML 本体',
      moduleRef: 'docs/ontology/outpatient',
      status: 'implemented',
      badge: '静态真源',
      summary: 'Ontology Plus 兼容 YAML 业务本体与独立实现绑定，驱动 CI 双层校验与文档站交互投影。',
      sourcePath: 'docs/ontology/outpatient/manifest.json',
      docRoute: PORTAL_ROUTES.ontology,
    },
  ]
}

export const BLUEPRINT_EDGES: readonly BlueprintEdge[] = [
  // L1 -> L2 runtime
  { from: 'apps/web', to: 'surface/his-sim', label: 'HTTP Command/Query', kind: 'runtime' },
  { from: 'apps/web', to: 'surface/fhir', label: 'FHIR 只读', kind: 'runtime' },
  { from: 'apps/web', to: 'surface/agent-voice', label: 'SSE / WS 语音', kind: 'runtime' },
  { from: 'apps/cli', to: 'surface/his-sim', label: 'HIS CLI 执行', kind: 'runtime' },
  { from: 'apps/cli', to: 'surface/fhir', label: 'FHIR 只读', kind: 'runtime' },
  { from: 'apps/cli', to: 'surface/agent-grant', label: 'Grant 鉴权', kind: 'runtime' },
  // L1 -> L3 workspace
  { from: 'apps/web', to: 'packages/ui', label: 'workspace · UI 原语', kind: 'workspace' },
  { from: 'apps/web', to: 'packages/core', label: 'workspace', kind: 'workspace' },
  { from: 'apps/web', to: 'packages/contracts', label: 'workspace', kind: 'workspace' },
  { from: 'apps/cli', to: 'packages/contracts', label: 'Catalog 驱动', kind: 'workspace' },
  { from: 'apps/docs', to: 'packages/ui', label: '复用原语', kind: 'workspace' },
  { from: 'apps/docs', to: 'packages/ontology', label: '本体投影', kind: 'workspace' },
  { from: 'apps/docs', to: 'packages/contracts', label: 'Catalog 投影', kind: 'workspace' },
  { from: 'apps/docs', to: 'docs/ontology/outpatient', label: '构建期读取', kind: 'runtime' },
  // L3 internal workspace DAG
  { from: 'packages/core', to: 'packages/contracts', label: '单向依赖', kind: 'workspace' },
  { from: 'packages/ontology', to: 'packages/contracts', label: '绑定校验', kind: 'workspace' },
  // L2 -> L3 contracts & L2 -> L4 runtime
  { from: 'surface/his-sim', to: 'packages/contracts', label: 'Zod 边界校验', kind: 'workspace' },
  { from: 'surface/his-sim', to: 'engine/identity', label: 'Origin + 身份', kind: 'runtime' },
  { from: 'surface/his-sim', to: 'engine/services', label: '业务分派', kind: 'runtime' },
  { from: 'surface/fhir', to: 'packages/contracts', label: 'R5 能力表', kind: 'workspace' },
  { from: 'surface/fhir', to: 'engine/identity', label: '权限校验', kind: 'runtime' },
  { from: 'surface/fhir', to: 'store/operational-sqlite', label: '白名单只读检索', kind: 'runtime' },
  { from: 'surface/agent-voice', to: 'engine/identity', label: '会话校验', kind: 'runtime' },
  { from: 'surface/agent-voice', to: 'engine/pi-durable-outbox', label: 'Park / Signal', kind: 'runtime' },
  { from: 'surface/agent-grant', to: 'engine/identity', label: 'Grant 校验', kind: 'runtime' },
  { from: 'surface/agent-grant', to: 'engine/command-executor', label: '控制面审计', kind: 'runtime' },
  // L4 internal & L4 -> L3/L5
  { from: 'engine/services', to: 'packages/core', label: '同构纯函数', kind: 'workspace' },
  { from: 'engine/services', to: 'engine/command-executor', label: '短事务提交', kind: 'runtime' },
  { from: 'engine/pi-durable-outbox', to: 'engine/services', label: '复用业务内核', kind: 'runtime' },
  { from: 'engine/command-executor', to: 'store/operational-sqlite', label: 'BEGIN IMMEDIATE', kind: 'runtime' },
  { from: 'engine/identity', to: 'store/operational-sqlite', label: '会话与成员表', kind: 'runtime' },
  { from: 'engine/services', to: 'store/reference-guideline-sqlite', label: '只读目录/指南', kind: 'runtime' },
  { from: 'engine/pi-durable-outbox', to: 'store/operational-sqlite', label: '会话与 Outbox', kind: 'runtime' },
  // Planned overlay edges
  { from: 'planned/stateless-mcp', to: 'packages/contracts', label: '共享 Catalog', kind: 'planned' },
  { from: 'planned/stateless-mcp', to: 'engine/services', label: '复用 Command', kind: 'planned' },
  { from: 'planned/hospital-wide-ontology', to: 'packages/ontology', label: '扩展模型校验', kind: 'planned' },
]
