# Agent Note: 内核同事务钩子注册表、静态方向无环门禁与报告发布回调迁移

Status: implemented

## Problem

> 注：本记录第 3 节关于 `WorkflowService` 在构造期直接挂载 `DIAGNOSTICS_REPORT_PUBLISHED_HOOK` 订阅的表述，已由[ModuleHost 三阶段装配、延迟可选端口代理、世界校验与路由禁用守卫迁入](2026-12-08-module-host-three-phase-assembly.md)演进并部分取代（现行订阅统一由 [outpatient/module.ts](../../../../apps/server/src/modules/outpatient/module.ts) 在 `ModuleHost` `link(ctx)` 阶段经作用域化 `inTransactionHooks` 挂载，并在回滚或停机时自动逆序回收）。

在模块化单体的跨模块协同中，存在需要在同一 SQLite 命令事务内保持原子一致的联动写入（例如医技检验报告发布时同步向门诊医患对话追加报告卡轮次）。此前这类联动依赖工作流组合层在构造期注入宿主回调函数（`reportPublished`）：

1. **跨模块事务依赖不可见且缺乏边界治理**：构造期回调绕过模块声明元数据，静态边界脚本无法识别模块间的隐式同事务反向依赖或同层循环依赖。
2. **缺少统一的事务内执行与防重入不变量**：回调未受内核原语约束，缺少“必须在活跃 SQLite 事务内同步执行”“禁止返回 Promise”“禁止重入 `CommandExecutor`”等运行期硬性保证。
3. **宿主接口职责膨胀**：医技端口（`DiagnosticsOutpatientHostPort` 与各申请服务宿主接口）被迫携带面向门诊对话层的 `reportPublished` 回调签名。

## Decision

在 L0 内核建立同事务钩子注册表原语，并在静态门禁与运行期执行一致的声明完整性、跨层方向与同层无环规则（整体 L0 内核原语脉络汇总于[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)）：

1. **内核同事务钩子原语（[in-transaction-hooks.ts](../../../../apps/server/src/kernel/in-transaction-hooks.ts)）**：
   - 提供 `createInTransactionHookToken(id, { publisherModuleId, description? })` 声明强类型令牌，强制绑定 `CLINMESH_MODULE_CATALOG` 中的唯一发布模块。
   - `InTransactionHookRegistry` 挂载于 [CommandExecutor](../../../../apps/server/src/kernel/command-executor.ts) 与 [SqliteUnitOfWork](../../../../apps/server/src/kernel/unit-of-work.ts) 并校验绑定同一数据库实例，通过 `CommandTransaction.publishHook(token, payload)` 暴露给命令处理函数；`WorkflowService` 与 `SqliteUnitOfWork` 默认复用 `commands.inTransactionHooks` 并拒绝不一致实例。
   - 钩子仅允许在活跃 SQLite 事务内同步执行（事务外调用确定性抛出 `OUTSIDE_TRANSACTION`；处理器在编译期由 `NoInfer<Payload>` 与 `SyncHookResult` 约束载荷与同步返回，运行期返回 Promise/thenable 时静默消费拒付并抛出 `ASYNC_HOOK_FORBIDDEN`）；监听列表按“订阅方层级升序 → 模块名升序 → 注册序升序”写时拷贝固化，发布中途被退订的监听者即时跳过且返回值反映实际执行数。
   - 任一钩子抛错直接沿当前命令事务传播，触发整条 SQLite 事务回滚（无 `command_receipt`、无 `command_effect`、无业务写入、无成功审计），由 `CommandExecutor.execute()` 按既有失败语义记录一条 `outcome = 'failed'` 的审计、FHIR `AuditEvent` 与 `action_trace`；幂等重放不重复触发钩子。
   - 活跃钩子集合禁止重入发布当前执行中的钩子（允许无环嵌套发布下游不同钩子，成环重入抛出 `HOOK_REENTRY_CYCLE`）；同时通过数据库级活跃执行深度守卫（`isInTransactionHookExecuting` / `assertNotReenteringFromInTransactionHook`）在钩子执行期间禁止重入 `CommandExecutor`（`execute`、`replayIfExists`、`auditRead`、`recordAuditEvent` 均确定性抛出 `IN_TRANSACTION_HOOK_COMMAND_REENTRY_FORBIDDEN`），允许钩子在调用方活跃事务内直接写库或通过 `SqliteUnitOfWork.runInTransaction` 使用 `SAVEPOINT` 写入。
2. **可静态解析声明与静／运行期一致的方向无环门禁**：
   - [ModuleDefinition](../../../../apps/server/src/kernel/module-host.ts) 新增可静态解析的 `publishesHooks` 与 `subscribesHooks` 字段。
   - [verify-in-transaction-hooks.ts](../../../../scripts/verify/verify-in-transaction-hooks.ts)（由 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 调用）与 `InTransactionHookRegistry` 复用同一套方向与环检测算法（`validateInTransactionHookDirection`、`findSameLayerHookCycles`）：订阅方模块层级不得低于发布方（允许低层→高层与同层→同层，禁止高层→低层）；同层模块间钩子订阅图必须无环（拒绝自环与多节点环）；基于词法作用域与跨文件重导出解析校验所有发布、订阅与注册调用，要求令牌定义于发布方模块目录内且全部发布／注册参数可静态解析。
3. **医技报告发布同事务联动（`diagnostics -> outpatient`）**：
   - 在 [diagnostics/ports.ts](../../../../apps/server/src/modules/diagnostics/ports.ts) 定义 `DIAGNOSTICS_REPORT_PUBLISHED_HOOK`，在 [diagnostics/module.ts](../../../../apps/server/src/modules/diagnostics/module.ts) 声明 `publishesHooks`，在 [outpatient/module.ts](../../../../apps/server/src/modules/outpatient/module.ts) 声明 `subscribesHooks`。
   - 检验、功能检查、放射与病理申请服务在报告发布事务内统一调用 `transaction.publishHook(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, ...)`，移除 `DiagnosticsOutpatientHostPort`、各申请服务宿主接口与 `createDiagnosticsOutpatientHostAdapter` 中的 `reportPublished` 构造期回调。
   - 原 `WorkflowService`（位于已退役的 `apps/server/src/composition/workflow-service.ts`）在组合层声明模块并注册 `outpatient` 订阅处理函数，仅对 `kind === 'laboratory'` 报告在同事务内调用 `outpatientService.appendReportCardTurn`，保持既有报告卡对话行为不变（现行订阅已由 `outpatient/module.ts` 在 `link(ctx)` 阶段自装配）。

## Alternatives considered

- **使用提交后异步事件或 `DomainEventBus` 追加报告卡对话轮**：提交后处理会打破“报告发布成功与门诊对话报告卡落库同原子提交”的一致性约束，异常时会出现报告已发布但门诊对话缺失报告卡的部分成功状态。
- **允许钩子内重入 `CommandExecutor.execute()`**：`CommandExecutor.execute()` 会启动独立 `BEGIN IMMEDIATE` 事务并提交回执与审计，在 SQLite 单连接事务中重入会触发嵌套事务冲突或破坏外层原子回滚边界；强制禁止重入并要求钩子在调用方事务内直接写入可保证单一事务边界清晰。
- **仅在运行期校验钩子方向与环路、不引入静态门禁**：仅靠运行期校验只能在触发对应装配路径时暴露违规；在 `verify-package-boundaries.ts` 中静态解析令牌、声明与调用点，可在无运行时启动的前提下立即阻断高层→低层订阅、同层成环与未声明注册。

## Consequences

- 跨模块同事务联动统一经内核 `InTransactionHookRegistry` 显式声明与注册，受静态门禁与运行期注册表双重守卫，任何反向跨层依赖、同层环路或未声明注册均无法通过检查。
- 钩子异常与 `CommandExecutor` 事务回滚完全一体化，失败时零业务残留且审计轨迹口径与普通命令失败保持一致。
- 医技模块不再持有面向门诊对话层的 `reportPublished` 宿主回调，组合层构造参数更简洁且既有医技／门诊报告卡行为零变更。
