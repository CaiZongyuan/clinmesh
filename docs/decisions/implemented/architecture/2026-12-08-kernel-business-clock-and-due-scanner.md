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
   - 统一暴露 `mode`（`'virtual' | 'wall'`）、`now(context)`、`tryNow(context)`、`revision(context)`、`advanceTo(context, targetIso)` 与 `onTick(listener)`。到期工作经 `registerDueScanner(scanner)` 注册。调用方可用 `waitForDueWork(context)` 等待某个工作区与 Epoch 的当前工作及合并推进消化完毕。
   - `VirtualBusinessClock` 基于 `scenario_epoch_state` 读写虚拟时间与递增 `clock_revision`，公开的 `state` 属性收窄为只读加播种接口 `BusinessClockStateStore`，阻止外部绕过 `advanceTo` 直接改写 `virtual_time`；`advanceTo` 无条件校验单调非递减（`CLOCK_BACKWARD_ADVANCE`）并在事件中携带 `previousNow`。
   - `WallBusinessClock` 只读取注入时间函数（默认 `() => new Date()`），按 `Math.floor(ms / tickIntervalMs)` 计算确定性 `revision`，`advanceTo` 确定性抛出 `CLOCK_ADVANCE_NOT_SUPPORTED`，通过 `triggerTick(context)` 发出推进事件。运行时在 `live` 中按该间隔安装推进任务，默认 60 秒。定时器每次从工作区表读取有效的常驻 Epoch，用 `unref()` 避免阻止进程退出，并在运行时关闭时停止。单个工作区触发失败时上报运行时错误，继续推进其余工作区。
2. **`scenario_epoch_state` 归属迁入 `kernel` 与全路径收口**：
   - 保留 `scenario_epoch_state` 既有表名与列结构不变，在 [table-ownership.ts](../../../../apps/server/src/kernel/table-ownership.ts) 中将其归属改为 `kernel`。
   - 全部绕过内核的直读直写（`CommandExecutor`、5 个组合适配器、`ScenarioRepository` 3 读 2 写并拆分与 `scenario_definition` 的联合查询、住院 `advanceTime` 与 `dsap-exam-harness`）统一收口至 `BusinessClock` 与 `BusinessClockStateStore`；5 个组合上下文适配器均将 `businessClock` 设为必填参数（移除静默自建 `virtual` 时钟兜底），`WorkflowService`、`SqliteUnitOfWork` 与 `ScenarioService` 在未显式传入 `businessClock` 时默认复用 `commands.businessClock`，确保同一事务执行链共享单一时钟实例。
   - [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 同步新增 `scenario_epoch_state` 源码静态 SQL 门禁（仅允许 `kernel/business-clock.ts`、`kernel/table-ownership.ts` 与显式单条离线迁移白名单 `infrastructure/sqlite/payment-cutover.ts` 引用该表），并将跨模块外键棘轮白名单重分类：移除 3 条 L1 目录表指向 `scenario_epoch_state` 的条目，附理由显式登记 `scenario_epoch_state(scenario_id) -> scenario_definition` 1 条，白名单总数由 59 条收紧为 57 条。
3. **事务安全的提交后推进通知**：
   - 独立调用 `VirtualBusinessClock.advanceTo` 时，读取、单调校验与更新包裹在同一 `BEGIN IMMEDIATE ... COMMIT` 事务内。提交后同步派发 `onTick`，并将到期扫描交给后台调度。
   - 在 `CommandExecutor.execute()` 或 `SqliteUnitOfWork.runInTransaction()` 中推进时，事件先进入事务通知帧。释放保存点时将事件并入父帧，回滚时丢弃对应帧，最外层 SQLite `COMMIT` 后发布。未受内核托管的事务中调用 `advanceTo` 会得到 `UNMANAGED_CLOCK_TRANSACTION`。
   - 内核事务提交后逐个隔离 `onTick` 监听器错误。独立调用 `advanceTo` 或 `WallBusinessClock.triggerTick` 时，普通监听器错误仍传给调用方。到期扫描和处理的错误独立上报运行时。
4. **到期工作扫描与执行** ([due-work.ts](../../../../apps/server/src/kernel/due-work.ts))：
   - `DueWorkScanner.listDue` 只读查询不晚于业务时间的条目，按 `urgent > high > routine`、到期时间和稳定的唯一键排序。游标须在更早条目被处理后仍可继续分页。`handle` 用自己的命令或事务幂等处理单项，完成后该项退出领域表中的到期条件。
   - 调度器按工作区与 Epoch 合并推进。拉页前采纳最新修订号，消化期间只记录一个最新推进。每页最多 100 项，每次拉页让出事件循环。同范围内先拉取各扫描器的高优先级条目，该优先级条目全部交给工作者后才从边界游标续拉较低优先级，避免低优先级页占满队列。工作者按优先级取已入队项，同级先入先出，并发上限为 4。
   - 队列容量为 200，拉满后暂停查询，待队列降至 100 再继续。临近容量时缩短查询页，保留每页之间的事件循环边界。同范围内相同稳定键的在途项只保留一份，处理失败的项在当前轮释放并等以后推进重扫。查询和执行前均检查 Epoch 有效性。
   - 关闭运行时会停止拉页和开始新处理，最多等待已执行项 5 秒。领域表承载待处理状态，重启后的推进可重新查询。Prometheus 指标 `clinmesh_due_work_backlog_count` 统计正在排队等待工作者的项数，无指标标签。

## Alternatives considered

- **在 `advanceTo` 事务提交前同步通知监听器与扫描器**：若后续审计写入或外层事务回滚，已执行扫描器的内存去重水位会永久停留在已回滚版本，导致后续真实推进静默漏扫；同时扫描器无法在回调中调用 `CommandExecutor.execute()`。采用内核事务通知帧栈并在 `COMMIT` 后刷新，零新增热路径 SQL 且完全消除回滚污染与嵌套事务冲突。
- **在 `advanceTo` 中允许调用方传入 `options.changed` 跳过读取与单调校验**：虽然可省去低频管理员时间推进中的一次主键查询，但会向公开内核 API 暴露静默倒拨时钟与丢失 `previousNow` 的漏洞，违背内核单调性不变量。
- **各组合服务未传 `businessClock` 时各自新建 `VirtualBusinessClock`**：调用方若先构造 `CommandExecutor` 再构造 `WorkflowService` 而未显式传时钟，会导致 `CommandExecutor` 的事务通知帧栈与 `WorkflowService` 推进使用的时钟实例分离。默认复用 `commands.businessClock` 从构造层面消除实例分裂。
- **在 `WallBusinessClock` 构造时安装计时器**。同一个时钟也供初始化工具和手动驱动的测试使用。由运行时按世界模式安装计时器，可复用启动失败和关闭时的任务清理。
- **一次读取整个范围再排序**。跨日快进可能让大量条目同时到期，读出的载荷会挤占 HTTP 请求的处理时间和进程内存。分页与低水位续拉将单次查询和待处理条目限制在固定范围内，已知的高优先级工作可先于队列里的常规工作执行。

## Consequences

- `apps/server/src/**` 中除 `kernel/business-clock.ts`、`kernel/table-ownership.ts` 与冻结的历史迁移工具 `payment-cutover.ts` 外，不再存在对 `scenario_epoch_state` 的直接引用；`canonicalStateHash` 在新建库、旧库升级与备份恢复三条路径保持确定一致。
- 时间推进接口在提交后返回，调用方可按范围等待后台调度空闲。失败与进程退出后的恢复依据领域表的到期条件，内存队列仅保存本次处理所需的工作。
- 跨模块外键棘轮白名单基准收紧为 57 条，`scenario_epoch_state(scenario_id) -> scenario_definition` 作为显式受控遗留项受门禁追踪（后续已由[仿真解耦、医技药房后台处理器归位、统一业务时钟接口与外键白名单收紧至 54](2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)经表重建迁移 `0137` 移除并将白名单进一步收紧至 54 条）。
