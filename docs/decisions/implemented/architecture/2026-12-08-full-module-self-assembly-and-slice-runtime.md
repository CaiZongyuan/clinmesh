# Agent Note: 全量 17 模块自装配、组合层与零订阅事件总线退役、切片重载与操作面收缩

Status: implemented

## Problem

> 注：本记录中关于 17 模块基线、医技／药房后台 Outbox 处理器归属、`clinical_request_context` 表归属与跨模块外键白名单历史基线的表述，已由[仿真解耦与外键白名单收紧至 54](2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)（14 类医技处理器归位 `diagnostics`、`pharmacy.ready` 归位 `pharmacy`、`clinical_request_context` 迁入 `kernel`、外键白名单降至 54 条）、[可选插件迁出与预设默认状态统一](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)（目录扩至 20 模块含 8 插件）与[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)进一步演进并部分更新；本记录确立的全量模块三阶段自装配、`composition/` 与 `DomainEventBus` 退役、切片重载及 `LEGACY_WORLD_IMPORT_ALLOWLIST` 清零继续有效。

在完成 `clinical-evidence` 拆出与 L0 三阶段装配原语后，服务端运行装配仍残留五项阻塞纵向切片独立启动的结构性耦合：

1. **大部分业务模块仍由组合根直接构造并依赖 `composition/`**：除 `voice` 与 `drg-cn` 外，其余 15 个模块的服务仍在 [runtime.ts](../../../../apps/server/src/runtime.ts) 与 `apps/server/src/composition/` 中手工实例化与拼接；住院检验／影像、住院医嘱／用药、住院收费／医保源与住院指南推荐逻辑寄宿在跨模块组合封装中而非归属模块内部。
2. **硬依赖过宽且残留 4 条跨世界导入白名单**：`outpatient`、`agent-runtime` 与 `case-simulation` 的 `requires` 包含非必需同级／下层模块，`agent-runtime` 与 `composition/` 仍以 4 条历史白名单条目跨世界静态导入仅 `sandbox` 的 `case-simulation`。
3. **缺少面向纵向切片与外部适配器的 `createClinMeshRuntime` 重载**：运行入口仅支持启动全院默认装配，既无法按显式子集关闭非核心 `domain` 模块，也缺少外部端口适配与私有临床算子注入入口。
4. **存在零订阅进程内事件总线且缺少 Outbox 缺消费方策略**：`apps/server/src/kernel/event-bus.ts`（`DomainEventBus`）已无业务订阅者却持续保留在内核与模块上下文中；下游消费模块关闭时，持久化 Outbox 事件因无显式缺消费方策略而积压或反复重试。
5. **禁用模块的操作仍暴露在可调用操作面中**：关闭模块后，`GET /api/his/v1/operations`、`/api/agents/capabilities` 与内置临床助手工具投影仍会列出禁用模块拥有的操作。

## Decision

部分取代[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)、[模块目录单一真相源、幽灵依赖清理与跨模块／跨世界棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)、[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)及[ModuleHost 三阶段装配、延迟可选端口代理、世界校验与路由禁用守卫迁入](2026-12-08-module-host-three-phase-assembly.md)中关于 `DomainEventBus`、仅 `voice`/`drg-cn` 自装配、宽 `requires` 基线与 4 条跨世界导入白名单的表述（同时承接[拆出 L2 `clinical-evidence` 模块、提示卡并入 `cds`、平台路由迁出 `/api/sim/v1` 与 26 个过渡例外清零](2026-12-08-clinical-evidence-extraction-and-zero-transition-exceptions.md)的模块拓扑，并落实[可组合纵向模块运行切片、全量迁移基线与开源三层资产隔离边界](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)中的全模块自装配、切片重载、Outbox 缺消费方策略与操作面收缩部分），完成全量模块自装配、组合层退役、切片重载与操作面收缩：

1. **全量 17 模块三阶段自装配与 `apps/server/src/composition/` 退役**：
   - 全部 17 个服务端模块均在各自 `modules/<id>/module.ts` 的 `register(ctx)` 内构造服务并注册端口（`PortRegistry.register<T>` 经 `NoInfer<T>` 在编译期阻断不完整端口实现），在 `link(ctx)` 内经消费方定义端口与延迟可选端口代理完成跨模块接线，在 `start(ctx)` 内启动模块级任务。
   - 删除整个 `apps/server/src/composition/` 目录并由 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 禁止回流；住院检查／冠脉造影回归 `diagnostics`、住院医嘱与药事回归 `pharmacy`、住院收费／医保源回归 `billing`、住院指南推荐回归 `cds`，患者作用域解析迁入 [agent-scope-resolver.ts](../../../../apps/server/src/modules/agent-runtime/application/agent-scope-resolver.ts) 并通过各业务模块只读端口协作。
   - [runtime.ts](../../../../apps/server/src/runtime.ts) 仅负责打开数据库、启动前世界校验、装配并启动 `ModuleHost`（含后置同步内核任务）及拼装薄兼容门面，不再直接实例化任何业务模块服务。
2. **硬依赖收窄、反向端口注入与 `LEGACY_WORLD_IMPORT_ALLOWLIST` 清零**：
   - 收窄硬前置 `requires` 并同步更新 [data-governance/domain/schemas.ts](../../../../apps/server/src/modules/data-governance/domain/schemas.ts) 的 `CANONICAL_MODULE_CATALOG.dependsOn`（由 `kernel-module-host.test.ts` 漂移测试守卫）：`outpatient` 仅硬依赖 `['identity', 'hospital-catalog', 'clinical-evidence']`，`agent-runtime` 仅硬依赖 `['identity', 'hospital-catalog']`，`case-simulation` 仅硬依赖 `['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence']`；其余跨模块协作全部迁入 `optionalConsumes`。
   - 反向与可选协作全部经消费方定义端口在 `link()` 注入：`DiagnosticSimulationResolverPort`（由 `diagnostics` 定义、`case-simulation` 仅在 `sandbox` 提供）、`PatientPersonaResponderPort`（由 `case-simulation` 仅在 `sandbox` 提供）与 `AgentOutputTelemetryPort`；彻底移除 `agent-runtime` 对 `case-simulation`、`outpatient`、`inpatient` 的硬依赖。
   - [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 中 `LEGACY_WORLD_IMPORT_ALLOWLIST` 由 4 条收紧至 **`0`（空数组 `[]`）**，并由 [verify-package-boundaries.spec.ts](../../../../scripts/verify/verify-package-boundaries.spec.ts) 锁定为零。
3. **`createClinMeshRuntime` 切片重载与外部适配器／私有算子注入**：
   - 无显式切片配置调用 `createClinMeshRuntime(options)` 默认按 `full-hospital × sandbox` 启动并保持既有 `ClinMeshFullRuntime` 返回形状不变。
   - 新增显式切片重载（传入 `assembly: ClinMeshSliceAssemblyOptions`，支持 `enabledModules`、`capabilityScope`、`externalPorts` / `externalAdapters`、`externalOutboxHandlers` 与 `privateClinicalOperators`），允许按需省略非 `core` 领域模块并返回精简 `ClinMeshSliceRuntime`（暴露 `app`、`resolvePort` / `tryResolvePort`、`moduleHost`、`bootedModules`、`dispatchPending` 与 `close()`）；缺少必选硬依赖或切片内任一请求模块启动失败时 fail-closed 拒绝启动，调用未启用 `optionalConsumes` 对端端口确定性抛出 `ModuleDisabledError`（`503 MODULE_DISABLED`）。
4. **删除零订阅 `DomainEventBus`、Outbox 缺消费方显式策略与操作面收缩**：
   - 删除零订阅进程内事件总线 `apps/server/src/kernel/event-bus.ts` 并清理全仓死引用，跨模块解耦统一收口于同步端口、内核 `InTransactionHookRegistry` 与持久化 Outbox。
   - [outbox-dispatcher.ts](../../../../apps/server/src/kernel/outbox-dispatcher.ts) 为每类已登记 Outbox 事件强制声明缺消费方策略（`'route-to-external-port'` 转发外部注入处理器或无处理器时转确认忽略，`'ack-and-audit-ignored'` 直接完成并写入审计链），确保下游模块关闭时零事件积压、零重试死循环且 `audit_head` 哈希链连续完整。
   - [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 为每项 HIS 操作声明归属模块 `ownerModule` 并提供 `listActiveHisOperations` / `isHisOperationEnabled`；禁用模块的操作从 [GET /api/his/v1/operations](../../../../apps/server/src/http/his-operations-handler.ts)、`/api/agents/capabilities` 与 [agent-his-tools.ts](../../../../apps/server/src/modules/agent-runtime/application/agent-his-tools.ts) 助手工具投影同步隐藏，直接 HTTP 调用对应路由由 `ModuleHost` 确定性返回 `503 MODULE_DISABLED`。

## Alternatives considered

- **在 `runtime.ts` 中保留 `composition/` 兼容壳并仅在切片重载中绕过**：双轨装配会持续制造全院路径与切片路径的行为漂移，并使 4 条跨世界导入白名单长期滞留；直接拆解并删除 `composition/`、统一由 `ModuleHost` 三阶段装配，确保全院与切片共用单一装配真相源。
- **对缺失 Outbox 消费方的事件直接丢弃不留审计或无限重试**：静默丢弃破坏可追溯性，无限重试会造成 Outbox 队列永久积压；为每类事件显式声明 `'route-to-external-port'` 或 `'ack-and-audit-ignored'` 并在忽略／路由时追加审计日志，兼顾零积压与完整可审计性。
- **仅靠路由层 `503 MODULE_DISABLED` 拦截而不收缩操作发现面与助手工具投影**：模型与 CLI 仍会发现并反复调用已禁用操作导致无谓失败；在操作目录元数据、发现端点与助手工具生成处同步过滤未启用模块，使可发现面与可执行面严格一致。

## Consequences

- 全部 17 个服务端模块均实现 `register → link → start` 独立自装配，`apps/server/src/composition/` 与 `apps/server/src/kernel/event-bus.ts` 永久退役，`LEGACY_WORLD_IMPORT_ALLOWLIST` 归零并通过静态门禁锁定。
- `outpatient`、`agent-runtime` 与 `case-simulation` 可在显式切片重载下脱离无关领域模块独立启动，支持外部端口适配器、外部 Outbox 处理器与私有临床算子注入，同时默认全院运行时向后兼容既有契约与测试。
- 禁用下游模块时 Outbox 保持零积压与完整 `audit_head` 链，可调用操作发现端点、内置助手工具投影与 `503 MODULE_DISABLED` 路由守卫保持一致收缩。
