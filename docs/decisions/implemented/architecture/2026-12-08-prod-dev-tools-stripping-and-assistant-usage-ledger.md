# Agent Note: 生产构建剥离开发期工具、产物隔离门禁与内置助手及 BYOK 模型用量统一记账

Status: implemented

## Problem

在 Preview 发布收口前，系统存在三处影响生产边界与成本治理的一致性缺口：

1. **开发期工具混入生产构建**：职工端组件目录（`/components`、`/settings/developer/components`）与工具调用摩擦反思（`/settings/developer/reflections`、`/api/agents/dev-reflections*` 及服务端写盘工具 `dev_reflect_friction`）随生产包一起打包挂载，且缺少自动化产物检查来证明生产产物不包含基准测试（`apps/server/benchmarks/`）、文档门户（`apps/docs/`）或本地开发启动器（`scripts/dev/`）。
2. **顶栏保留无后端占位入口**：用户菜单中存在无真实后端支撑的“通知 / 当前无待处理通知”占位子菜单。
3. **模型用量账本存在盲区**：`ModelUsageService` 仅计量经由 `OpenAIChatCompletionsClient` 的生成任务，内置临床助手经 `agent-runtime`（`pi-durable` / `ClinMeshProviderRegistry`）发出的对话、多步工具循环、压缩、侧边追问、连通性探测以及浏览器 BYOK（含患者代理自由问诊）调用未写入同一账本，也未受同一套 `ModelUsageControl` 配额与熔断约束。

## Decision

1. **开发期工具仅开发模式挂载，生产构建彻底剔除**：
   - `apps/web` 以 `import.meta.env.DEV` 门控组件目录与工具调用反思的路由、设置导航、搜索索引、工具标签、API 封装与懒加载卡片（`loadDevComponentCatalog`、`loadDevReflectionCard`、`loadDevReflectionsApi`），生产 `vite build` 阶段由静态常量折叠直接剪枝，不输出对应路由、文案或动态分块；协作画布（`/settings/developer/canvas`）保持正常挂载。
   - `apps/server` 在 `vite.config.ts` 注入编译期常量 `__CLINMESH_PRODUCTION_BUILD__ = true`，并在 `AgentSessionService.open` 与 `createAgentRuntimeRouter` 中同时按编译期常量与运行期 `NODE_ENV !== 'production'` 双重门控，仅在开发／测试环境动态加载 `agent-dev-reflection.ts` 并挂载 `/api/agents/dev-reflections*` 路由与 `dev_reflect_friction` 工具；生产构建不打包反思与写盘模块，生产运行模式对应路由返回 `404`。
2. **静态导入边界 + 构建产物自动化门禁**：
   - `scripts/verify/verify-package-boundaries.ts` 新增生产源码导入红线，禁止 `apps/server/src/**` 与 `apps/web/src/**` 非测试代码引用 `apps/server/benchmarks/**`、`apps/docs/**`／`@clinmesh/docs` 与 `scripts/dev/**`。
   - 新增 `scripts/verify/verify-production-artifacts.ts`（`pnpm verify:prod-artifacts`，接入 `pnpm check` 与 `scripts/ci/ci.ts` 的 `checks` 阶段），在构建后扫描 `apps/server/dist/` 与 `apps/web/dist/` 的文件名、内容及应用 `package.json`，断言零组件目录、零反思工具、零已移除通知占位文案、零基准测试、零文档门户与零本地启动器产物。
3. **移除无后端“通知”占位入口**：
   - 从 `WorkspaceShell`（`workspace-shell.tsx`）与 `workspace-i18n.ts` 移除 `NotificationsMenu` 及孤立占位文案，同步更新受影响的 Web 单测与 Playwright E2E 断言。
4. **内置助手与 BYOK 调用统一接入 `ModelUsageService` 与 `ModelUsageControl`**：
   - `packages/contracts/src/model-usage.ts` 扩展 `modelUsageFeatureSchema`（`clinician_assistant`、`clinician_assistant_compaction`、`clinician_assistant_side_chat`、`provider_connection_test`）与 `pi-agent` 预留边界适配器。
   - `ClinMeshProviderRegistry` 接入 `ModelUsageMeterPort`，在 `mock`、`live`（含 BYOK）与 `local-cli` 统一流式分发出口 `#dispatchMeteredStream` 执行预占（`begin`）、运行期停用中止（`run`）与终态结算（`finish`，含 `pi-ai` 分项 Token 映射与冻结定价），避免对传统注入测试 Provider 重复记账；同时拦截 `models.completeSimple`／`complete` 以覆盖会话压缩调用。
   - `AgentSessionService` 在所有临床助手入口（主对话、重试、压缩、侧边追问、审批／UI 桥接／协作画布唤醒、患者代理 BYOK 问诊及崩溃恢复 `beforeRequest` 兜底）绑定服务端可信上下文并在入队前执行 `assertAdmissible` 准入校验；`POST /api/agents/providers/test` 传入已鉴权 `usageActor`；路由层将 `ModelUsageControlError` 统一映射为 HTTP `409`，且严禁将 BYOK 密钥写入账本或审计记录。

## Alternatives considered

- **仅在运行期隐藏前端菜单按钮而保留静态导入**：生产包仍会携带组件目录与反思工具代码与路由，无法满足产物剥离与门禁要求。
- **在 HTTP 路由层按请求手动记账而非在 `ClinMeshProviderRegistry` 统一出口计量**：会遗漏 `pi-durable` 多步工具循环内部的二次及后续模型调用、自动压缩以及异步唤醒续跑，且无法在多步循环中途按配额拦截上游请求。
- **保留顶栏禁用态“通知”图标**：会继续暴露无后端支撑的假入口，违背界面最小真实能力原则。

## Consequences

- `apps/server/dist/` 与 `apps/web/dist/` 不再包含开发期组件目录、工具调用反思（含写盘工具）、占位通知、基准测试、文档门户与本地开发启动器代码，且由 `pnpm verify:boundaries` 与 `pnpm verify:prod-artifacts` 持续守卫。
- 内置临床助手（主诊对话、多步工具循环、压缩、侧边追问、连通性测试）与 BYOK 调用（含患者代理问诊）统一写入 `ModelUsageService` 账本并受工作区／部署双层 `ModelUsageControl` 配额与总开关控制；非管理员登录成员可在 `/api/model-usage/overview` 与 `/api/model-usage/requests` 查看自己发起的临床助手与连通性探测记录，管理员可统一审计与配额管控。
