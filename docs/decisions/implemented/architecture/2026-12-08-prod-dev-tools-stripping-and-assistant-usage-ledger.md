# Agent Note: 生产构建剥离开发期工具、产物隔离门禁与内置助手及 BYOK 模型用量统一记账

Status: implemented

## Problem

在 Preview 发布收口前，系统存在三处影响生产边界与成本治理的一致性缺口：

1. **开发期工具混入生产构建**：职工端组件目录（`/components`、`/settings/developer/components`）与工具调用摩擦反思（`/settings/developer/reflections`、`/api/agents/dev-reflections*` 及服务端写盘工具 `dev_reflect_friction`）随生产包一起打包挂载，且缺少自动化产物检查来证明生产产物不包含基准测试（`apps/server/benchmarks/`）、文档门户（`apps/docs/`）或本地开发启动器（`scripts/dev/`）。
2. **顶栏保留无后端占位入口**：用户菜单中存在无真实后端支撑的“通知 / 当前无待处理通知”占位子菜单。
3. **模型用量账本存在盲区**：`ModelUsageService` 仅计量经由 `OpenAIChatCompletionsClient` 的生成任务，内置临床助手经 `agent-runtime`（`pi-durable` / `ClinMeshProviderRegistry`）发出的对话、多步工具循环、压缩、侧边追问、连通性探测以及浏览器 BYOK（含患者代理自由问诊）调用未写入同一账本，也未受同一套 `ModelUsageControl` 配额与熔断约束。

## Decision

生产构建剥离开发工具与占位通知，建立产物门禁并统一模型用量账本：

1. **开发期工具仅开发模式挂载，生产构建彻底剔除**：
   - `apps/web` 以 `import.meta.env.DEV` 门控组件目录与工具调用反思的路由、设置导航、搜索索引、工具标签、API 封装与懒加载卡片（`loadDevComponentCatalog`、`loadDevReflectionCard`、`loadDevReflectionsApi`），生产 `vite build` 阶段由静态常量折叠直接剪枝，不输出对应路由、文案或动态分块；协作画布（`/settings/developer/canvas`）保持正常挂载，真实 `@clinmesh/ui` 控件计算几何与表格 `tabular-nums` 合同由 Playwright `--project=contracts` 浏览器合同测试（`apps/web/src/shell/ui-primitives.browser.test.ts`）持续守卫。
   - `apps/server` 在 `vite.config.ts` 注入编译期常量 `__CLINMESH_PRODUCTION_BUILD__ = true`，并在 `AgentSessionService.open` 与 `createAgentRuntimeRouter` 中同时按编译期常量与运行期 `NODE_ENV !== 'production'` 双重门控，仅在开发／测试环境动态加载 `agent-dev-reflection.ts` 并挂载 `/api/agents/dev-reflections*` 路由与 `dev_reflect_friction` 工具；生产构建不打包反思与写盘模块，生产运行模式对应路由返回 `404`（部分取代[Agent SSE 增量投影、语音限流护栏与开发反思边界](2026-12-01-agent-sse-voice-guardrails-and-dev-reflection-boundaries.md)中关于生产环境以只读 SQLite 模式保留反思接口的表述）。
2. **静态导入边界 + 构建产物自动化门禁**：
   - `scripts/verify/verify-package-boundaries.ts` 扩展生产源码导入红线（补充[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)），禁止 `apps/server/src/**`、`apps/web/src/**` 与 `packages/*/src/**` 非测试代码引用 `apps/server/benchmarks/**`、`apps/docs/**`／`@clinmesh/docs` 与 `scripts/dev/**`。
   - 新增 `scripts/verify/verify-production-artifacts.ts`（`pnpm verify:prod-artifacts`，接入 `pnpm check` 与 `scripts/ci/ci.ts` 的 `checks` 阶段），在构建后扫描 `apps/server/dist/` 与 `apps/web/dist/` 的文件名、内容及应用 `package.json`，断言零组件目录、零反思工具、零已移除通知占位文案、零基准测试（含 `backend-tasks`／`clinical-fixture`）、零文档门户与零本地启动器产物。
3. **移除无后端“通知”占位入口**：
   - 从 `WorkspaceShell`（`workspace-shell.tsx`）与 `workspace-i18n.ts` 移除 `NotificationsMenu` 及孤立占位文案，同步更新受影响的 Web 单测与 Playwright E2E 断言。
4. **内置助手与 BYOK 调用统一接入 `ModelUsageService` 与 `ModelUsageControl`**：
   - 沿用[统一模型调用账本、调用时计价与分层保留](2026-10-21-model-usage-accounting-control.md)的单库单账本与双层准入模型，在 `packages/contracts/src/model-usage.ts` 扩展 `modelUsageFeatureSchema`（`clinician_assistant`、`clinician_assistant_compaction`、`clinician_assistant_side_chat`、`provider_connection_test`）与 `pi-agent` 预留边界适配器。
   - `ClinMeshProviderRegistry` 接入 `ModelUsageMeterPort`，在 `mock`、`live`（含 BYOK）与 `local-cli` 统一流式分发出口 `#dispatchMeteredStream` 执行预占（`begin`，缺可信上下文时 fail-closed 拒绝派发）、运行期停用中止（`run`）与终态结算（`settle`，校验上游 `actualModel` 并在可选字段异常时回退最小结算以防 `reserved` 泄漏，按 `dsh-v1` 诚实映射分项 Token 并在无终态事件时补发兜底错误终止流）；`GenerationTask.beforeRequest` 与 `CompactionTask.beforeCompact` 为自动重试（`attempt > 1`）透传 `kind: 'rate-limit-retry'` 受 `automaticRetries` 约束，并在新回合与压缩／患者回合入口及 `finally` 清理旧控制错误缓存。
   - `AgentSessionService` 在所有临床助手入口（主对话、重试、手动／自动压缩、会话／独立侧边追问——独立侧边追问先经 `resolveAuthoritativeSessionScope` 校验病例与就诊作用域、审批／UI 桥接／协作画布唤醒、患者代理 BYOK 问诊及崩溃恢复兜底）绑定服务端可信上下文并执行 `assertAdmissible` 准入校验；`POST /api/agents/providers/test` 传入已鉴权 `usageActor`；路由层将 `ModelUsageControlError` 统一映射为 HTTP `409`，严禁将 BYOK 密钥写入账本或审计记录。
   - `ModelUsageService.#where()` 对非管理员视图将全部 4 项助手／探测特性严格按 `actorId` 隔离（同时覆盖无病例与绑定病例调用，并从门诊／住院共享病例条件中排除他人私人助手记录）。

衔接关系：承接[模块目录单一真相源与双棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)的边界门禁体系，落实[可组合纵向切片](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)的开发工具剥离与产物隔离门禁条款。

## Alternatives considered

- **仅在运行期隐藏前端菜单按钮而保留静态导入**：生产包仍会携带组件目录与反思工具代码与路由，无法满足产物剥离与门禁要求。
- **在 HTTP 路由层按请求手动记账而非在 `ClinMeshProviderRegistry` 统一出口计量**：会遗漏 `pi-durable` 多步工具循环内部的二次及后续模型调用、自动压缩以及异步唤醒续跑，且无法在多步循环中途按配额拦截上游请求。
- **保留顶栏禁用态“通知”图标**：会继续暴露无后端支撑的假入口，违背界面最小真实能力原则。

## Consequences

- `apps/server/dist/` 与 `apps/web/dist/` 不再包含开发期组件目录、工具调用反思（含写盘工具）、占位通知、基准测试、文档门户与本地开发启动器代码，且由 `pnpm verify:boundaries` 与 `pnpm verify:prod-artifacts` 持续守卫。
- 内置临床助手（主诊对话、多步工具循环、压缩、侧边追问、连通性测试）与 BYOK 调用（含患者代理问诊）统一写入 `ModelUsageService` 账本并受工作区／部署双层 `ModelUsageControl` 配额与总开关控制；非管理员登录成员可在 `/api/model-usage/overview` 与 `/api/model-usage/requests` 查看自己发起的临床助手与连通性探测记录，管理员可统一审计与配额管控。
