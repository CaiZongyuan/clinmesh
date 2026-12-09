# Agent Note: W1 L0 内核原语总览：三阶段装配、Profile v2 世界锁、系统主体与内核时钟／钩子

Status: implemented

## Problem

> 注：本记录关于 16 个模块目录、5 个可选模块、“领域模块锁定常驻开启”、`LEGACY_WORLD_IMPORT_ALLOWLIST`（7 条）、`LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST`（57 条）及 `LIVE_WORLD_NOT_YET_SUPPORTED` 阶段性阻断的表述，已由[拆出 L2 `clinical-evidence`](2026-12-08-clinical-evidence-extraction-and-zero-transition-exceptions.md)、[全量模块自装配与切片重载](2026-12-08-full-module-self-assembly-and-slice-runtime.md)、[仿真解耦与外键白名单收紧至 54](2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)、[可选插件迁出与预设默认状态统一](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)、[8 项部署策略与服务端加密凭据存储](2026-12-08-deployment-policy-and-encrypted-credentials.md)、[内核入站可靠性管线与后台系统主体](2026-12-08-kernel-inbound-reliability-and-background-principal.md)、[真实世界空库初始化与职工一次性哈希激活](2026-12-08-live-world-empty-init-and-staff-activation.md)及[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)演进并部分取代：现行目录为 20 个模块（含 8 插件），跨世界导入白名单已清零（0 条），跨模块外键白名单降至 54 条，`LIVE_WORLD_NOT_YET_SUPPORTED` 已移除，合规初始化后的 `live × specialist-lite` 可直接启动；本记录确立的四组 L0 内核原语及三阶段装配契约继续有效。

在[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)与[模块目录单一真相源、幽灵依赖清理与跨模块／跨世界棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)确立双层边界与双棘轮门禁后，服务端 L0 内核仍存在四项跨模块结构性耦合：

1. **装配阶段单一且硬／可选依赖混写**：`ModuleDefinition` 以单一 `dependsOn` 表达全部依赖并在单阶段 `register()` 内混做服务构造、跨模块接线与后台启动，缺少延迟可选端口代理与按阶段逆序回收语义，且未启用可选模块的 `503 MODULE_DISABLED` 路由守卫散落在 [app.ts](../../../../apps/server/src/app.ts)。
2. **运行装配配置缺少世界维度与只读能力矩阵**：v1 `.data/runtime-assembly.json` 仅记录模块开关与数据包，不含 `worldMode`、`capabilityScope`、`paymentGatePolicy` 或 11 个窄端口绑定，也缺少面向全体已登录职工的只读能力矩阵出口。
3. **数据库与启动顺序缺少世界锁及启动前零写入隔离**：SQLite `workspace` 表无 `world_mode` 列，且启动流程在建库写入后才装配模块，缺少配置与数据库世界不一致时的启动前零写入拒绝门禁。
4. **业务时间、同事务联动与系统执行主体边界不清**：`scenario_epoch_state` 归属 `case-simulation` 并被多处服务直查直写，缺少事务提交后 `onTick`／到期扫描去重合同；跨模块同事务联动依赖组合层构造期宿主回调，缺乏静／运行期一致的方向无环门禁；后台医技回报依赖硬编码系统主体且绕过落库激活态校验，管理员报告更正则将自身角色临时改写为医技系统角色导致审计与回执归属失真。

## Decision

在 L0 内核与身份基础层交付四组正交原语，并在不改变既有单实例本地 SQLite 拓扑与业务状态机行为的前提下收紧静态／运行期边界门禁。本记录汇总四组原语的整体设计边界与取代关系（各项机制与边缘语义的唯一详细 owner 归下方 6 份专题 Agent Note，现行系统拓扑合同归[系统范围与拓扑](../../../architecture/system.md#31-模块化单体)拥有；本组原语对应[可组合纵向模块运行切片、全量迁移基线与开源三层资产隔离边界](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)中已交付的 L0 内核底座部分，该提案整体仍处于 `proposed` 状态）：

1. **`ModuleHost` 三阶段装配、延迟可选端口代理与路由禁用守卫收口**：
   - 将 `ModuleDefinition.dependsOn` 拆分为硬前置 `requires` 与可选协作 `optionalConsumes`，并要求全部 16 个模块显式声明与 [CLINMESH_MODULE_CATALOG](../../../../apps/server/src/kernel/module-catalog.ts) 静态一致的 `worlds`（由 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) AST 门禁校验 `worlds` 与目录静态一致，并由 `ModuleHost` 在启动期校验当前世界支持与跨世界依赖隔离；同时移除 `agent-runtime` 无用的 `case-simulation` 依赖，将 `LEGACY_WORLD_IMPORT_ALLOWLIST` 收紧至 7 条）。
   - [module-host.ts](../../../../apps/server/src/kernel/module-host.ts) 提供 `createLazyOptionalPortProxy` / `optionalPort(token)`（目标模块未启用或卸载时确定性抛出 `ModuleDisabledError`，映射 `503 MODULE_DISABLED`），按 `register → link → start` 三阶段执行拓扑装配：`register(ctx)` 暴露冻结 `ctx.kernel` 并完成 `voice`、`drg-cn` 自装配试点；`link(ctx)` 解析可选端口并经按模块身份绑定的作用域化 `inTransactionHooks` 挂载同事务钩子（`outpatient/module.ts` 在此 fail-closed 挂载 `DIAGNOSTICS_REPORT_PUBLISHED_HOOK`）；全部模块 `start(ctx)` 完成后由 `ModuleHost.startKernelTasks()` 统一开启同步内核任务与集中定时器；任一阶段失败（含中途 `start()` 失败模块自身 `stop()`）、安全模式回滚（始终保留必选 `core` 与 `domain` 模块）或 `shutdown()` 按逆序幂等回收内核任务、模块任务、本轮钩子与资源。
   - 未启用可选模块的 `503 MODULE_DISABLED` 路由守卫从 `app.ts` 迁入 `ModuleHost`（`mountRoutes` / `mountDisabledModuleRouteGuards`）。详细合同见[ModuleHost 三阶段装配、延迟可选端口代理、世界校验与路由禁用守卫迁入](2026-12-08-module-host-three-phase-assembly.md)。
2. **两轴 `Runtime Assembly Profile` v2 与 11 端口能力矩阵**：
   - [runtime-assembly.ts](../../../../apps/server/src/kernel/runtime-assembly.ts) 升级运行装配配置至 `schemaVersion: 2`（含 `worldMode`、`capabilityScope`、`paymentGatePolicy` 及 11 端口 `capabilityBindings`）；`RuntimeAssemblyStore.read()` 在内存中只读兼容历史 v1 配置并确定性升为 `sandbox × full-hospital` 默认内置绑定，仅在首次显式写盘时以 v2 落盘。
   - 纯函数 `computeCapabilityReadOnly` 与 `buildCapabilityMatrix` 统一计算 11 端口能力矩阵：`GET /api/assembly/v1/profile`（仅管理员）返回 v2 配置与矩阵，新增 `GET /api/assembly/v1/capabilities` 向全部已登录职工暴露最小只读矩阵；前端 [schemas.ts](../../../../apps/web/src/features/data-governance/schemas.ts) 同步解析 v2。现行开关约束保持不变：`core` 与运行期必选 `domain` 模块仍锁定常驻开启，仅 5 个 `optional` 模块允许切换。详细合同见[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)。
3. **建库锁定的 World Mode 启动前零写入校验**：
   - 迁移 [0135_workspace-world-mode.sql](../../../../apps/server/drizzle/0135_workspace-world-mode.sql) 为 `workspace` 表增加不可变 `world_mode` 列（`CHECK (world_mode IN ('sandbox', 'live'))`，默认 `'sandbox'`）；仓储层不提供修改方法，`PUT /api/assembly/v1/profile` 尝试更改已锁定世界时以 `409 WORLD_MODE_IMMUTABLE` 拒绝。
   - [runtime.ts](../../../../apps/server/src/runtime.ts) 在打开／创建 SQLite 或执行迁移之前，只读解析装配配置与已有数据库文件并执行 `assertBootWorldModeCompatible()`：配置与任一 `workspace.world_mode` 不一致抛出 `WorldModeBootError('WORLD_MODE_MISMATCH')`，空库或已有 `live` 库以 `worldMode: 'live'` 启动抛出 `WorldModeBootError('LIVE_WORLD_NOT_YET_SUPPORTED')`；上述拒绝路径均不进入安全模式，且对数据库与装配文件保持零字节写入。服务端请求网关、上下文接口（`GET /api/auth/context`、`GET /api/agent/v1/context`）与 `clinmesh` CLI 本地三步预检统一消费该真实 `workspace.world_mode`。详细合同分别见[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)与[服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截](2026-12-08-gateway-and-cli-world-mode-enforcement.md)。
4. **系统主体原语、内核 `BusinessClock` 与同事务钩子方向门禁**：
   - **系统主体原语与报告更正归属**：在 [his.ts](../../../../packages/contracts/src/his.ts) 与 [command-executor.ts](../../../../apps/server/src/kernel/command-executor.ts) 引入 `ActorContext.actorKind`（`'human' | 'agent' | 'system'`）及独立 7 值 `systemRoleCodeSchema`；迁移 [0134_diagnostic-system-actors.sql](../../../../apps/server/drizzle/0134_diagnostic-system-actors.sql) 与 `provisionWorkspaceDiagnosticSystemActors` 幂等落库 `actor-lis-system`、`actor-ris-system`、`actor-pathology-system` 三个医技系统主体，后台医技回报统一经 `IdentityService.resolveSystemActor` 校验激活态与白名单并由 `CommandExecutor` 在执行入口强制拦截越权系统操作（`SYSTEM_ACTOR_OPERATION_NOT_ALLOWED`）；检验、放射、病理报告更正移除系统角色改写，统一归属管理员本人（`administrator`）并支持本人查询回执。详细合同见[系统主体原语、三医技系统主体落库与管理员报告更正归属](2026-12-08-system-principals-and-admin-report-correction.md)。
   - **内核 `BusinessClock` 与 `DueScanner`**：将 `scenario_epoch_state` 表所有权迁入 `kernel`（跨模块外键棘轮白名单由 59 条收紧至 57 条，并增设源码直查门禁），全路径收口至 [business-clock.ts](../../../../apps/server/src/kernel/business-clock.ts) 的 `VirtualBusinessClock`／`WallBusinessClock` 原语；依托内核事务通知帧栈保证 `onTick` 与按 `(workspaceId, epoch)` 单调去重的 `DueScanner` 仅在 SQLite 最外层 `COMMIT` 后触发、提交后错误隔离且回滚零泄漏。详细合同见[内核 Business Clock、`scenario_epoch_state` 归属迁入与到期扫描器协议](2026-12-08-kernel-business-clock-and-due-scanner.md)。
   - **内核同事务钩子与方向无环门禁**：建立 [in-transaction-hooks.ts](../../../../apps/server/src/kernel/in-transaction-hooks.ts) 注册表与 `CommandTransaction.publishHook`，强制同步、活跃事务内执行、事务整体回滚与禁重入 `CommandExecutor` 不变量，将 `DIAGNOSTICS_REPORT_PUBLISHED_HOOK` 迁离宿主构造期回调，并由 [verify-in-transaction-hooks.ts](../../../../scripts/verify/verify-in-transaction-hooks.ts) 与运行期共同守卫跨层方向与同层无环规则。详细合同见[内核同事务钩子注册表、静态方向无环门禁与报告发布回调迁移](2026-12-08-kernel-in-transaction-hooks.md)。

部分取代关系：本组原语对[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)仅部分取代其中关于单阶段 `register()` 装配、单一 `dependsOn`、`app.ts` 挂载 `503 MODULE_DISABLED` 路由守卫及 v1 `Runtime Assembly Profile` 的表述（该记录确立的双层模块化单体拓扑、单库表所有权、双轨包管理、**`core` 与运行期必选 `domain` 模块锁定常驻开启**（仅 5 个 `optional` 模块支持切换）以及 `last-known-good` 受管安全重启决策继续有效，未被取代）；同时由对应专题记录分别部分取代[模块目录单一真相源、幽灵依赖清理与跨模块／跨世界棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)关于 `app.ts` 禁用守卫与旧白名单基线（59→57、8→7）的表述，以及[门诊多岗位核心诊疗生命周期、七项完诊门禁与已完诊病例时间线](../feature/2026-08-25-encounter-completion-policy.md)关于报告更正改写为 `lis-system` 的归属约定。

## Alternatives considered

- **在 L0 原语落地前直接允许关闭业务领域模块或放开 `live` 世界启动**：缺少 `requires`/`optionalConsumes` 分离、延迟可选端口代理、启动前零写入世界锁、内核时钟收口与系统主体激活校验时，关闭领域模块或切换世界会引发隐式空表误判、启动期脏写入与审计归属失真；先以纯 L0 原语固化不变量并保持 `core`/`domain` 模块锁定常驻开启与 `live` 启动拒绝，零破坏既有全院闭环与测试基线。
- **把全部 16 个模块一次性迁入 `ModuleHost` 自装配并重写 `createClinMeshRuntime` 返回形状**：一次性大改组合根会同时牵动百余个集成测试与住院／门诊内部构造顺序；先确立三阶段原语并以 `voice`、`drg-cn` 与 `outpatient` `link` 钩子挂载验证机制，同时保持 `createClinMeshRuntime` 兼容返回形状，风险边界最清晰。
- **在 6 份专题 Agent Note 之外再复制全量细则至本总览，或仅保留 6 份零散记录不做总览归档**：复制细则会违反单一事实源并制造漂移，缺失总览则难以从单一入口把握四组 L0 原语之间的协同关系与对既有边界决策的精确取代范围；采用“1 份精炼总览 + 6 份唯一 owner 专题 Note”的双向交叉索引结构兼顾全局可读性与零重复维护。

## Consequences

- L0 内核具备完整的三阶段模块装配、延迟可选端口代理、`Runtime Assembly Profile` v2 与 11 端口只读能力矩阵、建库锁定 `workspace.world_mode` 启动前零写入门禁、系统主体激活态校验、提交后事务安全 `BusinessClock`/`DueScanner` 与静／运行期一致的同事务钩子方向门禁，且新建库、旧库升级与备份恢复三条路径的 `canonicalStateHash` 保持确定一致。
- 静态边界门禁（`pnpm verify:boundaries`）按棘轮进一步收紧：跨模块 SQLite 外键白名单降至 57 条，跨世界导入白名单降至 7 条，并新增 `scenario_epoch_state` 源码 SQL 门禁、`module.ts` `worlds` 一致性 AST 门禁与同事务钩子声明／方向／同层无环门禁。
- W1 阶段交付时曾保留 `core`/`domain` 模块锁定常驻开启（仅 5 个 `optional` 可切换）与 `LIVE_WORLD_NOT_YET_SUPPORTED` 启动阻断；其中可拆装切片与 8 插件边界、54 条外键棘轮、0 条世界导入白名单及移除 `LIVE_WORLD_NOT_YET_SUPPORTED` 开放合规 `live × specialist-lite` 启动已由[可选插件迁出与预设默认状态统一](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)与[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)部分取代，跨世界 `WORLD_MODE_MISMATCH` 与零写入启动守卫继续有效。
