# Agent Note: ModuleHost 三阶段装配、延迟可选端口代理、世界校验与路由禁用守卫迁入

Status: implemented

## Problem

在单一 `register()` 装配模型与单一 `dependsOn` 依赖列表下，服务端模块宿主存在四类结构性缺口：

1. **硬前置依赖与可选协作未区分**：`ModuleDefinition.dependsOn` 将启动顺序硬依赖与可选协作混为一谈，导致双向可选协作容易被误判为拓扑环，且模块无法以统一、强类型的延迟端口代理对接可选模块（未启用时缺少统一的 `503 MODULE_DISABLED` 失败语义）。
2. **装配阶段单一，缺少连接与后台启动隔离**：服务构造、端口注册、跨模块接线与后台任务启动全部混在单个 `register()` 回调中，既无法在全部模块注册完毕后统一解析可选端口，也无法区分“停止后台任务”与“关闭已注册资源”的失败清理顺序。
3. **模块世界属性缺少静／运行期双重守卫**：`ModuleDefinition` 未显式声明 `worlds`，`ModuleHost` 启动时既未按当前世界拒绝不支持的模块，也未阻止支持 `live` 的模块经 `requires`、`optionalConsumes` 或 `consumesPorts` 指向仅 `sandbox` 模块；同时 `agent-runtime/module.ts` 残留未使用的 `case-simulation` 依赖与 `CASE_SIMULATION_PORT` 消费。
4. **未启用模块 `503 MODULE_DISABLED` 路由守卫散落在入口层**：[app.ts](../../../../apps/server/src/app.ts) 自行遍历 `CLINMESH_MODULE_CATALOG` 挂载禁用路由前缀，使模块启停守卫与 `ModuleHost` 路由装配职责分离。

## Decision

在 [module-host.ts](../../../../apps/server/src/kernel/module-host.ts) 与 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 中落地三阶段装配原语、延迟可选端口代理、静／运行期世界一致性校验与路由守卫归位：

1. **拆分 `requires` / `optionalConsumes` 与延迟可选端口代理**：
   - 将 `ModuleDefinition.dependsOn` 拆分为硬前置 `requires` 与可选协作 `optionalConsumes`，并同步更新全部 16 个 `apps/server/src/modules/*/module.ts`。
   - `validateAndSortModules()`、`validateToggleOff()` 与安全模式回滚裁剪仅以 `requires` 建图和判环；双向 `optionalConsumes` 不会触发 `CYCLIC_DEPENDENCY`，禁用仅被 `optionalConsumes` 引用的模块不会被拦截。
   - 提供 `createLazyOptionalPortProxy()`（并在 `link` 上下文暴露 `optionalPort(token)`）与 `ModuleDisabledError`（`code: 'MODULE_DISABLED'`、`status: 503`）：目标模块已启用且端口已注册时透明转发属性读取与绑定 `this` 的方法调用；目标模块未启用或已卸载时，任意方法及嵌套方法调用确定性抛出 `ModuleDisabledError`，同时放行 `then`/`catch`/`finally` 避免误触发 Promise 解析。
2. **`register → link → start` 三阶段生命周期与逆序幂等清理**：
   - `register(ctx)` 按 `requires` 拓扑序构造服务并注册端口；上下文对象与只读内核服务集合 `ctx.kernel`（`businessClock`、`inTransactionHooks`、`commands`、`unitOfWork`、`outbox`、`fhir`）均经 `Object.freeze` 冻结暴露。
   - `link(ctx)` 仅在全部已启用模块完成 `register` 后按拓扑序执行，用于解析可选端口代理、挂载同事务钩子与注册 Outbox 处理器，不承担后台任务启动。
   - `start(ctx)` 仅在全部模块完成 `link` 后按拓扑序执行，用于调用模块可选启动钩子开启后台任务。
   - 任一阶段失败或调用 `host.shutdown()` 时，统一先按逆序停止全部已启动模块（`stop`），再按逆序关闭全部已注册模块（`close` / `shutdown`），每条停止与关闭记录受状态位守卫严格幂等；`core`/`domain` 模块在任一阶段失败直接拒绝启动，`optional` 模块在任一阶段运行期失败均在完整清理后沿用安全模式回滚至 `lastKnownGood`（或仅核心模块）语义。
3. **模块 `worlds` 静态一致门禁、启动期跨世界校验与 `agent-runtime` 棘轮收紧**：
   - 全部 16 个 `ModuleDefinition` 显式声明静态 `worlds` 数组；[verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 经 AST 解析校验每个 `modules/<id>/module.ts` 的 `worlds` 与 [CLINMESH_MODULE_CATALOG](../../../../apps/server/src/kernel/module-catalog.ts) 完全一致（缺失、非常量、重复或不一致均阻断门禁）。
   - `ModuleHost.boot()` 接受 `worldMode: 'sandbox' | 'live'`（默认 `'sandbox'`）：启动时拒绝激活不支持当前世界的模块（`WORLD_NOT_SUPPORTED`），并在任意世界下拒绝支持 `live` 的模块通过 `requires`、`optionalConsumes`、`consumesPorts` 或 `link` 期 `optionalPort()` 指向仅 `sandbox` 模块（`CROSS_WORLD_DEPENDENCY`）。
   - 移除 [agent-runtime/module.ts](../../../../apps/server/src/modules/agent-runtime/module.ts) 中未使用的 `case-simulation` 依赖与 `CASE_SIMULATION_PORT` 消费，同步更新 `CANONICAL_MODULE_CATALOG`，并从 `LEGACY_WORLD_IMPORT_ALLOWLIST` 移除该条白名单（总计由 8 处收紧至 7 处，`agent-runtime → case-simulation` 由 3 处降至 2 处）。
4. **未启用模块 `503 MODULE_DISABLED` 路由守卫归入 `ModuleHost`**：
   - `ModuleHost` 在装配完成阶段依据 `CLINMESH_MODULE_CATALOG` 的 `disabledRoutePrefixes` 直接在 `host.app` 挂载 `503 MODULE_DISABLED` 守卫（复用 `apiErrorBody` 保持响应结构与 `X-Correlation-Id` 一致），并暴露 `mountRoutes(app)` 与 `mountDisabledModuleRouteGuards(app)`。
   - [app.ts](../../../../apps/server/src/app.ts) 统一通过 `options.moduleHost.mountRoutes(app)` 接入模块路由与禁用守卫，不再导入或遍历 `CLINMESH_MODULE_CATALOG`。

## Alternatives considered

- **继续保留单一 `dependsOn` 并在可选模块接线处手写 `ports.tryResolve()` 判空**：每处调用点都需要重复判断端口是否存在并各自拼装错误码，既无法在模块元数据层区分硬前置与可选协作，也容易在跨模块调用中遗漏统一的 `503 MODULE_DISABLED` 语义。
- **在 `ModuleHost` 清理阶段对外部注入的 `InTransactionHookRegistry` 调用 `clear()`**：当前运行时由组合层在 `ModuleHost.boot()` 之前注册部分同事务钩子；若可选模块回滚时直接清空外部注册表，会误删宿主既有钩子。改为仅按需增量声明尚未登记的模块钩子元数据、仅清空 `ModuleHost` 自有 `ports`/`events`/`outbox` 注册表，可确保回滚无副作用。
- **仅在运行期检查 `ModuleDefinition.worlds` 而不增加 AST 静态门禁**：未启动到对应世界分支时模块定义与目录的漂移会被掩盖；在 `verify-package-boundaries.ts` 中静态比对 `module.ts` 与 `CLINMESH_MODULE_CATALOG` 可在提交前即时阻断漂移。

## Consequences

- 模块硬依赖与可选协作语义分离明确，支持 `register → link → start` 确定性三阶段装配、相互可选端口懒代理以及失败／停机时的逆序幂等资源回收。
- 模块世界一致性与 `live → sandbox` 依赖隔离同时受静态 AST 门禁与 `ModuleHost` 启动期双重守卫，`LEGACY_WORLD_IMPORT_ALLOWLIST` 按棘轮规则单调缩减至 7 条。
- 禁用模块路由的 `503 MODULE_DISABLED` 守卫完全收口于 `ModuleHost`，`app.ts` 进一步瘦身且无论直连 `host.app` 还是经 `createApp({ moduleHost })` 均具备一致的禁用路由响应。
