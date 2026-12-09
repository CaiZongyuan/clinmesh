# Agent Note: ModuleHost 三阶段装配、延迟可选端口代理、世界校验与路由禁用守卫迁入

Status: implemented

## Problem

> 注：本记录关于仅 `voice`/`drg-cn` 自装配试点、16 个模块基线及 `LEGACY_WORLD_IMPORT_ALLOWLIST`（7 条）的表述，已由[全量模块自装配与切片重载](2026-12-08-full-module-self-assembly-and-slice-runtime.md)、[可选插件迁出与预设默认状态统一](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)与[OpenTelemetry 全链路埋点与独立 /metrics 监听](2026-12-08-opentelemetry-instrumentation-and-metrics-listener.md)演进并部分取代：现行全部 20 个模块（含 8 个经 `OptionalModuleLoader` 动态加载且缺失时返回 `PLUGIN_NOT_INSTALLED` 的可选插件）均经 `ModuleHost` 自装配，`composition/` 与 `DomainEventBus` 已退役，`LEGACY_WORLD_IMPORT_ALLOWLIST` 已归零，`PortRegistry` 通过 `transformOnRegister` 统一包裹全部 11 类窄端口遥测；本记录确立的三阶段装配原语、延迟可选端口代理与 `ModuleHost` 禁用路由守卫继续有效。

在单一 `register()` 装配模型与单一 `dependsOn` 依赖列表下，服务端模块宿主存在四类结构性缺口：

1. **硬前置依赖与可选协作未区分**：`ModuleDefinition.dependsOn` 将启动顺序硬依赖与可选协作混为一谈，导致双向可选协作容易被误判为拓扑环，且模块无法以统一、强类型的延迟端口代理对接可选模块（未启用时缺少统一的 `503 MODULE_DISABLED` 失败语义）。
2. **装配阶段单一，缺少连接与后台启动隔离**：服务构造、端口注册、跨模块接线与后台任务启动全部混在单个 `register()` 回调中，既无法在全部模块注册完毕后统一解析可选端口，也无法区分“停止后台任务”“回收本轮同事务钩子注册”与“关闭已注册资源”的失败清理顺序。
3. **模块世界属性缺少静／运行期双重守卫**：`ModuleDefinition` 未显式声明 `worlds`，`ModuleHost` 启动时既未按当前世界拒绝不支持的模块，也未阻止支持 `live` 的模块经 `requires`、`optionalConsumes` 或 `consumesPorts` 指向仅 `sandbox` 模块；同时 `agent-runtime/module.ts` 残留未使用的 `case-simulation` 依赖与 `CASE_SIMULATION_PORT` 消费。
4. **未启用模块 `503 MODULE_DISABLED` 路由守卫散落在入口层**：[app.ts](../../../../apps/server/src/app.ts) 自行遍历 `CLINMESH_MODULE_CATALOG` 挂载禁用路由前缀，使模块启停守卫与 `ModuleHost` 路由装配职责分离。

## Decision

部分取代[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)中关于 `ModuleDefinition` 单一 `dependsOn`／单阶段 `register()` 装配及 `app.ts` 挂载 `503 MODULE_DISABLED` 守卫的表述，[模块目录单一真相源、幽灵依赖清理与跨模块／跨世界棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)中关于 `app.ts` 派生 5 条禁用路由守卫与 8 条跨世界导入白名单基线的表述，以及[内核同事务钩子注册表、静态方向无环门禁与报告发布回调迁移](2026-12-08-kernel-in-transaction-hooks.md)第 3 节中关于 `WorkflowService` 构造期直接挂载 `DIAGNOSTICS_REPORT_PUBLISHED_HOOK` 的表述，在 [module-host.ts](../../../../apps/server/src/kernel/module-host.ts)、[in-transaction-hooks.ts](../../../../apps/server/src/kernel/in-transaction-hooks.ts) 与 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 中落地三阶段装配原语、延迟可选端口代理、静／运行期世界一致性校验、路由守卫归位与试点模块自装配（整体 L0 内核原语脉络汇总于[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)）：

1. **拆分 `requires` / `optionalConsumes` 与延迟可选端口代理**：
   - 将 `ModuleDefinition.dependsOn` 拆分为硬前置 `requires` 与可选协作 `optionalConsumes`，并同步更新全部 16 个 `apps/server/src/modules/*/module.ts`。
   - `validateAndSortModules()`、`validateToggleOff()` 与安全模式回滚裁剪仅以 `requires` 建图和判环；双向 `optionalConsumes` 不会触发 `CYCLIC_DEPENDENCY`，禁用仅被 `optionalConsumes` 引用的模块不会被拦截。
   - 提供 `createLazyOptionalPortProxy()`（并在 `link` 上下文暴露 `optionalPort(token)`）与 `ModuleDisabledError`（`code: 'MODULE_DISABLED'`、`status: 503`）：目标模块已启用且端口已注册时透明转发属性读取、冻结对象属性描述符归一化及绑定 `this` 的方法调用，且每次调用（含解构出的函数引用）均动态重查 `PortRegistry`；目标模块未启用或已卸载时，任意方法及嵌套方法调用确定性抛出 `ModuleDisabledError`，同时放行 `then`/`catch`/`finally` 避免误触发 Promise 解析。
2. **`register → link → start` 三阶段生命周期、自装配试点、同事务钩子连接挂载与内核后置启动步骤**：
   - `register(ctx)` 按 `requires` 拓扑序构造服务并注册端口；上下文对象与只读内核服务集合 `ctx.kernel`（`businessClock`、`inTransactionHooks`、`commands`、`unitOfWork`、`outbox`、`fhir`）均经 `Object.freeze` 冻结暴露。可选模块 [voice/module.ts](../../../../apps/server/src/modules/voice/module.ts) 与 [drg-cn/module.ts](../../../../apps/server/src/modules/drg-cn/module.ts) 在各自 `register(ctx)` 内完成 `VoiceService`、`DrgCnService`（含 DRG 规则包加载）的实例化、端口注册与 `close` 清理，[runtime.ts](../../../../apps/server/src/runtime.ts) 通过 `ModuleHost` 端口注册表动态读取 `voice` 与 `drgCn`（保留既有返回对象形状）；同时移除 `voice` 对 `agent-runtime` 的无用硬依赖与 `AGENT_RUNTIME_PORT` 消费，同步收紧 `CANONICAL_MODULE_CATALOG`。
   - `link(ctx)` 仅在全部已启用模块完成 `register` 后按拓扑序执行，用于解析可选端口代理、挂载同事务钩子与注册 Outbox 处理器，不承担后台任务启动；`buildKernelServices` 依次从 `options.inTransactionHooks`、`unitOfWork`、`commands` 推导同事务钩子注册表并在实例不一致时报错，每个模块的 `link` 上下文暴露按该模块身份绑定的作用域代理 `inTransactionHooks`（拒绝冒用其他 `subscriberModuleId` 或替其他模块声明钩子，抛出 `InTransactionHookError('SUBSCRIBER_MISMATCH')`），记录本轮启动新增的模块声明与监听清理句柄。[outpatient/module.ts](../../../../apps/server/src/modules/outpatient/module.ts) 在 `link(ctx)` 阶段统一挂载 `DIAGNOSTICS_REPORT_PUBLISHED_HOOK` 订阅（缺少 `kernel.inTransactionHooks` 时立即失败关闭）以向门诊医患对话追加检验报告卡，原 `apps/server/src/composition/workflow-service.ts`（现已随 `composition/` 退役）不再在构造函数内直接挂载该钩子。
   - `start(ctx)` 仅在全部模块完成 `link` 后按拓扑序执行，用于调用模块可选启动钩子开启后台任务；进入 `start()` 前先标记 `record.started = true`，保证中途失败模块自身的幂等 `stop()` 亦在清理期执行以释放已开启的局部句柄。全部模块 `start` 完成后，[runtime.ts](../../../../apps/server/src/runtime.ts) 经 `ModuleHost.startKernelTasks()` 统一开启同步内核任务（模型用量恢复分发订阅及三个集中定时器：Outbox 分发定时器、检验服务发布定时器、模型用量压缩定时器），沿用 `autoDispatchIntervalMs` 语义并在入口校验非负有限值；`startKernelTasks()` 在编译期与运行期共同拒绝 Promise／thenable 或非停止函数返回值，并在中途失败、`shutdown()` 竞态、`runtime.close()` 或 `host.shutdown()` 时按逆序幂等停止释放并解除宿主引用。
   - 任一阶段失败或调用 `host.shutdown()` 时，统一先按逆序停止全部已启动的内核后置任务与已启动模块（含中途失败的当前模块，保留 `this` 绑定调用 `stop`），再逆序销毁本轮通过 `link` 注册的同事务钩子、按逆序关闭全部已注册模块（保留 `this` 绑定调用 `close` / `shutdown`）并调用 `InTransactionHookRegistry.undeclareModule()` 反声明本轮新增的模块声明，同时完整保留宿主外部预注册的同事务钩子；每条停止、关闭与销毁记录严格幂等。`core`/`domain` 模块、结构性 `ModuleGraphError` 或显式配置校验失败抛出的 `FatalModuleConfigurationError`（例如显式 DRG 规则／审核包 fail-closed 校验失败）在主启动与回滚尝试的任一阶段均直接拒绝启动而不降级至安全模式或仅核心模式；其余 `optional` 模块运行期失败在完整清理后进入安全模式回滚，始终保留当前世界全部必选 `core` 与 `domain` 模块（叠加过滤后兼容当前世界的 `lastKnownGood` 可选模块）。
3. **模块 `worlds` 静态一致门禁、启动期跨世界校验与 `agent-runtime` 棘轮收紧**：
   - 全部 16 个 `ModuleDefinition` 显式声明静态 `worlds` 数组；[verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 经 AST 解析校验每个 `modules/<id>/module.ts` 的 `worlds` 与 [CLINMESH_MODULE_CATALOG](../../../../apps/server/src/kernel/module-catalog.ts) 完全一致（缺失、非常量、重复、尾部不透明展开、动态计算键、访问器／方法或内容不一致均阻断门禁，同时忽略非模块定义的辅助字面量）。
   - `ModuleHost.boot()` 从 v2 装配配置继承 `worldMode`（缺省 `'sandbox'`，显式传入与既有配置不一致时以 `WorldModeBootError('WORLD_MODE_MISMATCH')` 拒绝启动且不降级至安全模式，详见[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)）：启动时拒绝激活不支持当前世界的模块（`WORLD_NOT_SUPPORTED`），并在任意世界下拒绝支持 `live` 的模块通过 `requires`（优先于 `MISSING_DEPENDENCY` 报错）、`optionalConsumes`、`consumesPorts` 或 `link` 期 `optionalPort()`（综合校验显式 `moduleId`、`token.owner`、全部 `providesPorts` 声明方及已注册 `providerModuleId`）指向仅 `sandbox` 模块（`CROSS_WORLD_DEPENDENCY`）。
   - 移除 [agent-runtime/module.ts](../../../../apps/server/src/modules/agent-runtime/module.ts) 中未使用的 `case-simulation` 依赖与 `CASE_SIMULATION_PORT` 消费，同步更新 `CANONICAL_MODULE_CATALOG`，并从 `LEGACY_WORLD_IMPORT_ALLOWLIST` 移除该条白名单（总计由 8 处收紧至 7 处，`agent-runtime → case-simulation` 由 3 处降至 2 处）。
4. **未启用模块 `503 MODULE_DISABLED` 路由守卫归入 `ModuleHost`**：
   - `ModuleHost` 在装配完成阶段依据 `CLINMESH_MODULE_CATALOG` 的 `disabledRoutePrefixes` 直接在 `host.app` 挂载 `503 MODULE_DISABLED` 守卫（复用 `apiErrorBody` 保持响应结构与 `X-Correlation-Id` 一致），并暴露幂等且自挂载安全的 `mountRoutes(app)` 与 `mountDisabledModuleRouteGuards(app)`。
   - [app.ts](../../../../apps/server/src/app.ts) 统一通过 `options.moduleHost.mountRoutes(app)` 接入模块路由与禁用守卫，在 `handleAppError` 显式将 `ModuleDisabledError` 映射为 `503` 响应，不再导入或遍历 `CLINMESH_MODULE_CATALOG`。

## Alternatives considered

- **继续保留单一 `dependsOn` 并在可选模块接线处手写 `ports.tryResolve()` 判空**：每处调用点都需要重复判断端口是否存在并各自拼装错误码，既无法在模块元数据层区分硬前置与可选协作，也容易在跨模块调用中遗漏统一的 `503 MODULE_DISABLED` 语义。
- **在 `ModuleHost` 清理阶段直接调用 `inTransactionHooks.clear()` 或完全不清理已注册钩子**：直接调用 `clear()` 会误删宿主组合层在 `ModuleHost.boot()` 之前注册的外部同事务钩子；完全不清理则会在安全模式回滚或 `shutdown()` 后残留僵尸／重复监听句柄。在 `InTransactionHookRegistry` 增加 `undeclareModule()` 并在 `link` 阶段通过作用域代理追踪本轮新增声明与 disposer，可在零副作用的前提下实现精确逆序回收。
- **仅在运行期检查 `ModuleDefinition.worlds` 而不增加 AST 静态门禁**：未启动到对应世界分支时模块定义与目录的漂移会被掩盖；在 `verify-package-boundaries.ts` 中静态比对 `module.ts` 与 `CLINMESH_MODULE_CATALOG` 并对不透明展开、计算键与访问器 fail-closed，可在提交前即时阻断漂移。

## Consequences

- 模块硬依赖与可选协作语义分离明确，支持 `register → link → start` 确定性三阶段装配、相互可选端口懒代理以及失败／回滚／停机时的作用域化逆序幂等资源回收（含同事务钩子清理）。
- 模块世界一致性与 `live → sandbox` 依赖隔离同时受静态 AST 门禁与 `ModuleHost` 启动期双重守卫，`LEGACY_WORLD_IMPORT_ALLOWLIST` 按棘轮规则单调缩减至 7 条。
- 禁用模块路由的 `503 MODULE_DISABLED` 守卫完全收口于 `ModuleHost`，`app.ts` 进一步瘦身且无论直连 `host.app`、经 `createApp({ moduleHost })` 还是路由内部抛出 `ModuleDisabledError` 均返回一致的 `503 MODULE_DISABLED` 响应。
