# Agent Note: 模块目录单一真相源、幽灵依赖清理与跨模块／跨世界棘轮门禁

Status: implemented

## Problem

> 注：本记录第 1 节关于 `app.ts` 遍历目录挂载 5 条 `503 MODULE_DISABLED` 路由守卫、第 3 节关于 59 条跨模块外键白名单基线，以及第 4 节关于 8 条历史跨世界导入白名单基线的表述，已由[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)及其专题记录——[ModuleHost 三阶段装配、延迟可选端口代理、世界校验与路由禁用守卫迁入](2026-12-08-module-host-three-phase-assembly.md)、[内核 Business Clock、`scenario_epoch_state` 归属迁入与到期扫描器协议](2026-12-08-kernel-business-clock-and-due-scanner.md)与[内核同事务钩子注册表、静态方向无环门禁与报告发布回调迁移](2026-12-08-kernel-in-transaction-hooks.md)——演进并部分取代（现行禁用路由守卫统一由 `ModuleHost` 挂载，`verify-package-boundaries.ts` 新增 `module.ts` `worlds` 一致性 AST 门禁与同事务钩子方向无环门禁，`LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST` 已由 59 条收紧至 57 条，`LEGACY_WORLD_IMPORT_ALLOWLIST` 已由 8 条收紧至 7 条），随后由[拆出 L2 `clinical-evidence` 模块、提示卡并入 `cds`、平台路由迁出 `/api/sim/v1` 与 26 个过渡例外清零](2026-12-08-clinical-evidence-extraction-and-zero-transition-exceptions.md)将 `CLINMESH_MODULE_CATALOG` 扩展至 17 个模块并将白名单收紧至 4 条，最终由[全量 17 模块自装配、组合层与零订阅事件总线退役、切片重载与操作面收缩](2026-12-08-full-module-self-assembly-and-slice-runtime.md)将 `LEGACY_WORLD_IMPORT_ALLOWLIST` 清零（`0` 条）并永久退役 `apps/server/src/composition/`，再由[仿真解耦、医技药房后台处理器归位、统一业务时钟接口与外键白名单收紧至 54](2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)将 `LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST` 进一步收紧至 **54 条**。

在[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)落地后，服务端模块清单与架构门禁仍残留三类结构漂移风险：

1. **模块清单多点手写、易发生静默漂移**：16 个 L1–L4 服务端模块的 ID、分层、必选／可选等级（`tier`）、允许运行世界（`worlds`）及禁用路由前缀分别散落在 `runtime-assembly.ts`、`ModuleHost`、`data-governance` 领域 schema、`app.ts` 的 `503 MODULE_DISABLED` 兜底路由、`table-ownership.ts` 归属类型联合以及 `verify-package-boundaries.ts` 的静态分层映射中，增删模块或调整装配属性时极易遗漏同步。
2. **包级幽灵依赖残留在依赖清单中**：`packages/agent-mirage/package.json` 声明了对 `@clinmesh/data-foundation` 的未实际使用依赖，使包边界检查与依赖图呈现虚假耦合。
3. **缺少跨模块 SQL 外键与跨世界源码导入的机械棘轮**：既有 AST 边界门禁守卫了模块间 TS 导入方向与表读写归属，但未校验 Drizzle 迁移中指向其他业务模块表的跨模块 SQLite 外键，也未基于模块所属世界阻止支持 `live` 的服务端模块或 `apps/server/src/composition/` 新增对仅 `sandbox` 模块（`case-simulation`、`agent-mirage`）的依赖，削弱后续纵向切片解耦与 `live` 运行模式收敛。

## Decision

部分取代[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)第 4 节中早期门禁范围的表述，确立模块目录单一真相源、双向 `package.json` 依赖审计以及只减不增的双棘轮机械门禁（整体模块拓扑继续归[系统范围与拓扑](../../../architecture/system.md#31-模块化单体)拥有）：

1. **纯静态模块目录单一真相源（`CLINMESH_MODULE_CATALOG`）**：
   - 在无 Node I/O 依赖的 [module-catalog.ts](../../../../apps/server/src/kernel/module-catalog.ts) 定义 `CLINMESH_MODULE_CATALOG`（涵盖全部 16 个 L1–L4 服务端模块的 `id`、`layer`、`tier`、`worlds`、`disabledRoutePrefixes` 与 `experimental` 标记），并由 `runtime-assembly.ts` 与 `kernel/index.ts` 重导出，避免 `modules/data-governance/domain/schemas.ts` 传递引入 `node:fs` 或 `node:crypto`。
   - `ModuleHost`、`app.ts` 的 5 条可选模块 `503 MODULE_DISABLED` 路由守卫、`data-governance` 规范目录与 `clinMeshModuleIdSchema`、[table-ownership.ts](../../../../apps/server/src/kernel/table-ownership.ts) 的 `owner` 类型以及 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 中的分层与世界集合全部直接从 `CLINMESH_MODULE_CATALOG` 派生。
   - 边界门禁强制校验 `table-ownership.ts` 中每张表与表前缀的 `owner` 必须是常量字面量且属于 `kernel` 或 `CLINMESH_MODULE_CATALOG` 注册模块 ID，拒绝非常量表达式或未知归属静默跳过。
2. **幽灵依赖清理与包清单对称守卫**：
   - 移除 `packages/agent-mirage/package.json` 中对 `@clinmesh/data-foundation` 的幽灵依赖；`verify-package-boundaries.ts` 同步审计 `packages/agent-mirage/package.json` 与 `packages/data-foundation/package.json` 的全部四类依赖区（`dependencies`、`devDependencies`、`peerDependencies`、`optionalDependencies`），从清单层与源码 AST 层双重阻断两包相互侵入。
3. **跨模块 SQLite 外键只减不增棘轮门禁**：
   - `verify-package-boundaries.ts` 在内存 SQLite（`:memory:`）完整回放 `apps/server/drizzle/*.sql` 活跃迁移，通过 `PRAGMA foreign_key_list` 结合 `table-ownership.ts` 实时解析当前生效的全部外键约束。
   - 目标表归属 L0（`kernel`）或 L1 基础层（`identity`、`hospital-catalog`、`data-governance`）的跨模块外键允许存在；指向 L2–L4 业务模块表的跨模块外键受 `LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST` 严格管制——按单条约束 `source_table(col1, ...) -> target_table` 逐项登记 59 条历史基线（防止同对表静默新增第二条外键）。
   - 门禁采用一对一单调递减语义：新增任何跨业务模块外键、出现重复条目或存在已从活跃迁移中消除的陈旧白名单条目，均直接导致 `pnpm verify:boundaries` 失败。
4. **基于模块世界元数据的跨世界导入棘轮门禁**：
   - `verify-package-boundaries.ts` 直接从 `CLINMESH_MODULE_CATALOG` 的 `worlds` 字段派生仅 `sandbox` 模块集合（`case-simulation`、`agent-mirage`）与支持 `live` 的模块集合，禁止后者及 `apps/server/src/composition/` 新增任何指向仅 `sandbox` 模块（含包名与相对路径）的静态或动态导入。
   - 既有 8 条历史过渡边（`composition/` 5 处与 `agent-runtime` 3 处）按 `<relPath> -> <targetModuleId>` 冻结在 `LEGACY_WORLD_IMPORT_ALLOWLIST` 中，同样执行只减不增与陈旧条目清理校验。

## Alternatives considered

- **将 `CLINMESH_MODULE_CATALOG` 留在 `runtime-assembly.ts` 中**：`runtime-assembly.ts` 承担装配文件读写与哈希校验，依赖 `node:fs` 与 `node:crypto`；若直接导出目录供 `data-governance/domain/schemas.ts` 引用，会破坏领域层零 Node I/O 边界。抽离至纯静态 `kernel/module-catalog.ts` 可同时满足单真源与领域纯净性。
- **通过正则静态解析 SQL 迁移文本而非在 `:memory:` SQLite 回放 `PRAGMA foreign_key_list`**：Drizzle 迁移包含 `ALTER TABLE`、表重建、多列复合外键与删表演进，文本正则难以准确还原最终生效约束；基于内存 SQLite 回放真实迁移再读 `PRAGMA foreign_key_list` 零近似误差且与运行期数据库行为完全一致。
- **按 `(source_table, target_table)` 表对而非单条约束签名登记外键白名单，或不校验陈旧白名单条目**：按表对登记会在既有耦合表对间漏放新增第二条外键；跳过陈旧条目检查则会让历史豁免永久残留、失去“只减不增”收敛约束。
- **一次性重构全部 59 条历史跨模块外键与 8 条跨世界导入**：波及门诊、住院、DRG 与仿真大量迁移和运行时接线，风险面过大；先落地严格棘轮立刻止血，再随后续纵向切片迭代逐步消减白名单更稳妥。

## Consequences

- 新增、移除或调整任何服务端模块的分层、等级、运行世界或禁用路由前缀只需修改 `CLINMESH_MODULE_CATALOG` 一处，装配宿主、路由兜底、表归属校验与双棘轮门禁自动保持一致。
- 所有 PR 在 `pnpm verify:boundaries` 阶段自动拦截新增跨业务模块 SQL 外键、新增 `live → sandbox` 跨世界导入以及幽灵包依赖回潮；每消除一条历史外键或跨世界导入时，必须在同一提交中从对应白名单移除陈旧条目，确保技术债严格单调收敛。
- 边界门禁新增 `:memory:` SQLite 迁移回放步骤，增加了轻量本地执行开销，换取对真实生效外键集合的确定性校验。
