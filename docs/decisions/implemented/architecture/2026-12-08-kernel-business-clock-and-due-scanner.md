# Agent Note: 内核 Business Clock、`scenario_epoch_state` 归属迁入与到期扫描器协议

Status: implemented

## Problem

在单库模块化单体落地后，业务时间（`scenario_epoch_state.virtual_time`）仍归属 `case-simulation` 模块并被内核、多个组合适配器、住院时间推进与考卷测试工具直接以 SQL 读写：

1. **业务时间依赖耦合仿真表**：`CommandExecutor` 行动轨迹、门诊／医技／住院／药房／收费 5 个组合适配器、`ScenarioRepository` 与 `dsap-exam-harness` 直接查询或更新 `scenario_epoch_state`，导致业务时间获取无法统一抽象，也无法在不篡改全局时钟的前提下支持纯墙钟时间源。
2. **缺少事务安全的时间推进通知与扫描去重合同**：虚拟时间在 `CommandExecutor.execute()` 事务内推进；若监听器或到期扫描器在事务提交前被同步调用，则既会因后续回滚永久污染内存去重水位，也会在扫描器执行新命令时触发 SQLite 嵌套事务失败。
3. **跨模块外键统计口径与真实归属失真**：三张 L1 目录表指向 `scenario_epoch_state` 的外键在 `scenario_epoch_state` 归属 `case-simulation` 时被计入跨业务模块白名单，掩盖了时钟状态属于 L0 内核这一事实。

## Decision

在 L0 内核确立唯一的业务时间与到期扫描器原语，并更新 [模块目录单一真相源、幽灵依赖清理与跨模块／跨世界棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md) 中的跨模块外键基线计数（整体 L0 内核原语脉络汇总于[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)，关联提案见 [可组合纵向切片与三层开源边界](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)）：

1. **内核 `BusinessClock` 原语与双模式合同（[business-clock.ts](../../../../apps/server/src/kernel/business-clock.ts)）**：
   - 统一暴露 `mode`（`'virtual' | 'wall'`）、`now(context)`、`tryNow(context)`、`revision(context)`、`advanceTo(context, targetIso)`、`onTick(listener)` 与 `registerDueScanner(scanner)`。
   - `VirtualBusinessClock` 基于 `scenario_epoch_state` 读写虚拟时间与递增 `clock_revision`，公开的 `state` 属性收窄为只读加播种接口 `BusinessClockStateStore`，阻止外部绕过 `advanceTo` 直接改写 `virtual_time`；`advanceTo` 无条件校验单调非递减（`CLOCK_BACKWARD_ADVANCE`）并在事件中携带 `previousNow`。
   - `WallBusinessClock` 只读取注入时间函数（默认 `() => new Date()`），按 `Math.floor(ms / tickIntervalMs)` 计算确定性 `revision`，`advanceTo` 确定性抛出 `CLOCK_ADVANCE_NOT_SUPPORTED`，绝不修改全局时间、不挂载后台定时器，仅提供手动 `triggerTick(context)` 入口供显式驱动。
2. **`scenario_epoch_state` 归属迁入 `kernel` 与全路径收口**：
   - 保留 `scenario_epoch_state` 既有表名与列结构不变，在 [table-ownership.ts](../../../../apps/server/src/kernel/table-ownership.ts) 中将其归属改为 `kernel`。
   - 全部绕过内核的直读直写（`CommandExecutor`、5 个组合适配器、`ScenarioRepository` 3 读 2 写并拆分与 `scenario_definition` 的联合查询、住院 `advanceTime` 与 `dsap-exam-harness`）统一收口至 `BusinessClock` 与 `BusinessClockStateStore`；5 个组合上下文适配器均将 `businessClock` 设为必填参数（移除静默自建 `virtual` 时钟兜底），`WorkflowService`、`SqliteUnitOfWork` 与 `ScenarioService` 在未显式传入 `businessClock` 时默认复用 `commands.businessClock`，确保同一事务执行链共享单一时钟实例。
   - [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 同步新增 `scenario_epoch_state` 源码静态 SQL 门禁（仅允许 `kernel/business-clock.ts`、`kernel/table-ownership.ts` 与显式单条离线迁移白名单 `infrastructure/sqlite/payment-cutover.ts` 引用该表），并将跨模块外键棘轮白名单重分类：移除 3 条 L1 目录表指向 `scenario_epoch_state` 的条目，附理由显式登记 `scenario_epoch_state(scenario_id) -> scenario_definition` 1 条，白名单总数由 59 条收紧为 57 条。
3. **事务安全提交后通知与 `DueScanner` 去重失败语义**：
   - 独立调用 `VirtualBusinessClock.advanceTo` 时，读取、单调校验与更新包裹在同一 `BEGIN IMMEDIATE ... COMMIT` 事务内，提交后再同步派发 `onTick` 通知。
   - 在 `CommandExecutor.execute()` 与 `SqliteUnitOfWork.runInTransaction()`（含嵌套 `SAVEPOINT`）内调用 `advanceTo` 时，tick 事件压入内核事务通知帧栈：外层或保存点回滚时直接丢弃对应帧，不发幽灵 tick、不推进去重水位；保存点释放时并入父帧；仅在最外层 SQLite `COMMIT` 完成后同步刷出，允许监听器与扫描器安全调用 `CommandExecutor.execute()`。若存在未受 `CommandExecutor`/`SqliteUnitOfWork` 托管的环境 SQLite 事务（例如外部手工 `BEGIN`），`advanceTo` 确定性抛出 `UNMANAGED_CLOCK_TRANSACTION` 拒绝推进，防止保存点释放被误当作最终提交。
   - `CommandExecutor` 与 `SqliteUnitOfWork` 最外层提交后刷新均采用按监听器隔离错误语义（`isolateErrors: true`）：单个监听器或扫描器抛错不会推翻已提交事务或命令回执，也不会阻断后续监听器；独立调用 `advanceTo` 或 `WallBusinessClock.triggerTick` 时异常向调用方抛出，且失败扫描器的去重水位与 `WallBusinessClock` 的 `previousNow` 均仅在执行成功后推进，保证失败后重试不被错误去重或污染。
   - `DueScanner` 按 `(workspaceId, epoch)` 作用域对 `clockRevision` 执行单调去重，抑制同版本重入递归；当扫描回调同步推进至更高 `clockRevision` 时，暂存最新更高版本事件并在当前扫描返回（包括当前扫描抛错）后继续迭代续扫，防止高版本 tick 丢失；通知中途退订即时跳过后续投递。

## Alternatives considered

- **在 `advanceTo` 事务提交前同步通知监听器与扫描器**：若后续审计写入或外层事务回滚，已执行扫描器的内存去重水位会永久停留在已回滚版本，导致后续真实推进静默漏扫；同时扫描器无法在回调中调用 `CommandExecutor.execute()`。采用内核事务通知帧栈并在 `COMMIT` 后刷新，零新增热路径 SQL 且完全消除回滚污染与嵌套事务冲突。
- **在 `advanceTo` 中允许调用方传入 `options.changed` 跳过读取与单调校验**：虽然可省去低频管理员时间推进中的一次主键查询，但会向公开内核 API 暴露静默倒拨时钟与丢失 `previousNow` 的漏洞，违背内核单调性不变量。
- **各组合服务未传 `businessClock` 时各自新建 `VirtualBusinessClock`**：调用方若先构造 `CommandExecutor` 再构造 `WorkflowService` 而未显式传时钟，会导致 `CommandExecutor` 的事务通知帧栈与 `WorkflowService` 推进使用的时钟实例分离。默认复用 `commands.businessClock` 从构造层面消除实例分裂。
- **仅在 `WallBusinessClock` 中替换全局 `Date` 或挂载 `setInterval` 定时器**：会污染认证令牌过期、审计壁钟时间与测试确定性；纯注入函数加显式 `triggerTick` 入口保持时钟隔离且不改变既有运行时行为。

## Consequences

- `apps/server/src/**` 中除 `kernel/business-clock.ts`、`kernel/table-ownership.ts` 与冻结的历史迁移工具 `payment-cutover.ts` 外，不再存在对 `scenario_epoch_state` 的直接引用；`canonicalStateHash` 在新建库、旧库升级与备份恢复三条路径保持确定一致。
- 业务时间推进的 `onTick` 与 `DueScanner` 通知严格遵守提交后触发语义，回滚零泄漏，失败监听器在命令提交后被隔离且不误推进去重水位。
- 跨模块外键棘轮白名单基准收紧为 57 条，`scenario_epoch_state(scenario_id) -> scenario_definition` 作为显式受控遗留项受门禁追踪（后续已由[仿真解耦、医技药房后台处理器归位、统一业务时钟接口与外键白名单收紧至 54](2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)经表重建迁移 `0137` 移除并将白名单进一步收紧至 54 条）。

**部分取代。** 手动驱动墙钟的运行时策略及同步 `DueScanner` 协议（含去重和错误传播）已被部分取代。业务时间与时钟状态归属、单调推进和提交后 tick 通知仍由本记录说明。参见[真实时钟定时推进与到期工作调度](2026-12-09-business-clock-pump-and-due-work-scheduler.md)。
