# Agent Note: 模块化单体垂直边界、单库表所有权与双轨包加载装配架构

Status: implemented

## Problem

> 注：本记录关于 16 模块、5 插件、领域模块常驻锁定、单阶段 `register()`、`app.ts` 路由守卫、v1 Profile、`DomainEventBus`、门诊收费耦合及早期门禁的表述，已由[模块目录单一真相源](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)、[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)、[ModuleHost 三阶段装配](2026-12-08-module-host-three-phase-assembly.md)、[Profile v2 与世界锁](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)、[全量模块自装配](2026-12-08-full-module-self-assembly-and-slice-runtime.md)、[仿真解耦与外键白名单 54](2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)、[可选插件迁出](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)、[8 项部署策略与加密凭据](2026-12-08-deployment-policy-and-encrypted-credentials.md)、[门诊收费门禁策略与直入接诊](2026-12-08-outpatient-payment-gate-policy-and-direct-intake.md)及[预设启动矩阵与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)演进并部分取代：现行 `CLINMESH_MODULE_CATALOG` 为 20 个自装配模块（含 8 可删插件），`composition/` 与 `DomainEventBus` 已退役，跨世界导入白名单归零、外键白名单收紧至 54 条，`specialist-lite` 及 `live` 预设支持按切片裁剪并开放合规真实世界启动（全院设置页仍保持必选模块锁定与 `last-known-good` 安全重启）。本记录确立的双层模块化单体拓扑、单库表所有权与双轨包管理决策继续有效。

在早期演进中，ClinMesh 虽在[系统范围与拓扑](../../../architecture/system.md#31-模块化单体)声明采用模块化单体，但源码层尚未形成可机械守卫的真实模块边界：

1. **后端业务服务与路由高度平铺耦合**：百余个服务端业务与场景文件平铺在原 `apps/server/src/application/`，单文件 `workflow-service.ts` 直连数十个同级服务与 SQLite 模块，住院子文件间存在双向循环引用，原单体 `apps/server/src/app.ts` 集中承载数百条路由，`apps/server/src/runtime.ts` 通过手工回调与内联 SQL 编排跨领域联动。
2. **机械边界门禁对服务端与前端内部失效**：[verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 早期仅校验跨 workspace 包方向，对 `apps/server` 内部跨模块深层导入、跨表直查、业务领域层依赖 Hono/SQLite 或 `apps/web` 功能耦合缺少静态守卫。
3. **前端功能页面与后端域错位**：原 `apps/web/src/app/` 平铺堆积了上百个页面与住院子组件文件，缺少与后端垂域对齐的功能模块边界与可视化模块/数据包设置入口。
4. **缺少统一的模块与数据包引入装配机制**：随着统一数据底座、医院配置包、科研湖仓与可选 Mirage 探索适配层落地，系统需要清晰区分“代码功能模块装配”与“声明式数据包加载”，并支持在设置界面安全启用、切换与受控重启，防止误配可选模块导致实例无法启动。

## Decision

以单进程本地 Node.js + 本地 SQLite、零强制外部常驻服务为唯一演进基线，落地双层模块化单体边界宪章、全表单主所有权门禁与双轨包加载装配架构，并同步完成后端（Wave 1）与前端（Wave 2）两阶段结构收敛。

### 1. 双层模块化单体物理拓扑

- **跨应用共享与独立平台引擎（`packages/*`，6 个包，严格单向 DAG）**：
  - 既有 `@clinmesh/contracts`（按业务与平台域拆分子路径入口，含 `hisOperationCatalog` 与数据治理契约）、`@clinmesh/core`（无平台依赖领域纯函数）、`@clinmesh/ontology`（11 模型本体内核）与 `@clinmesh/ui`（独立视觉原语与 `@ui-sdk/react` 桥接）。
  - 新增 **`@clinmesh/data-foundation`**：独立的数据目录、契约、存储抽象、Pack 生命周期、SQL on FHIR v2 与按需 DuckLake 湖仓治理引擎（仅依赖 `@clinmesh/contracts` 与 Node 基础设施库，不依赖 HIS 服务端、Web、Hono 或 Mirage）。
  - 新增可选 **`@clinmesh/agent-mirage`**：仅依赖 `@clinmesh/contracts` 与 Mirage / `pi-durable` 包（不依赖 `@clinmesh/data-foundation`），经 `OperationClient` 提供的可选 Mirage 只读 VFS 与虚拟 `clinmesh` CLI 投影适配包，仅在启用 `agent-mirage` 模块时经 `ModuleHost` 懒加载。
- **后端薄技术内核（`apps/server/src/kernel/`，零临床规则）**：收敛 SQLite 连接与共享 `SqliteUnitOfWork`、`CommandExecutor`、`FhirRepository`、`OutboxDispatcher`、`PortRegistry`、`WorkspaceRepository`、`table-ownership.ts`、`RuntimeAssemblyStore` 与 `ModuleHost`（首期引入的 `DomainEventBus` 已于后续全量模块自装配阶段退役）。
- **后端规范垂域与可选模块（`apps/server/src/modules/<id>/`，L1–L4 严格单向分层）**：首期落地 16 个模块，现行已演进为 20 个自装配模块（3 `core` + 9 `domain` + 8 个可物理删除的 `optional` 插件，详见文首注与[系统范围与拓扑](../../../architecture/system.md#31-模块化单体)）；原平铺目录 `apps/server/src/application/` 已彻底退役并由边界门禁禁止回流，[app.ts](../../../../apps/server/src/app.ts) 收敛为极薄路由挂载入口（未启用可选模块 `503 MODULE_DISABLED` 兜底守卫首期挂于 `app.ts`，现行由 `ModuleHost` 统一接管）。每个模块自包含 `index.ts`（唯一公开门面）、`ports.ts`（显式跨模块端口）、`domain/`（纯规则与状态机）、`application/`（用例编排）、`infra/`（私有表仓储）、`http/`（子路由注册）与 `module.ts`（`ModuleDefinition` 清单与装配入口）：
  - **L1 基础与配置层（3 `core`）**：`identity`（认证、十岗位、Membership、Agent Capability Grant）、`hospital-catalog`（声明式 **Hospital Configuration Pack** 加载与本院目录/组织/床位/价目，消费 `ReferenceProviderPort`）、`data-governance`（挂载 `@clinmesh/data-foundation`、资产目录与 Pack API、装配配置与策略控制面）。
  - **L2 临床核心层（同层互调只走显式 Port，消除循环引用）**：首期落地 `cds`（确定性风险评分、医嘱组套、双层质控与离线指南检索，仅经只读端口读数，不反向依赖门诊/住院）、`diagnostics`（共享检查申请内核与检验/功能检查/影像/病理）、`pharmacy`（门诊处方、住院医嘱药事、药事安全、库存与发药）、`billing`（共享收退款、医保待遇与住院结算）、可选 `drg-cn`（可插拔中国 CHS-DRG 分组与医保办核定）、`outpatient`（挂号、分诊、问诊、12 字段病历、门诊诊断与七项完诊门禁）、`inpatient`（入院、床位、转科、手术与同台 PCI、出院召回与病案归档）；现行 L2 另拆出独立 `clinical-evidence` 与可选插件 `remote-distribution`。
  - **L3 仿真与病例编排层**：`case-simulation`（来源中性 `GoldenCaseCompiler`、**Case Pack** 编译物化、**Case Run**、**Case Truth** 硬隔离、**Patient Persona**、**Epoch** 重置重放与 LIS/RIS/病理模拟器，仅 `sandbox` 世界装载）。
  - **L4 智能交互与可选适配层**：`agent-runtime`（`pi-durable` 双智能体会话、经 `hisOperationCatalog` 投影工具、GenUI / Artifacts、模型用量与开发反思），以及 L4 独立可选插件（首期 4 项：`voice`、`fhir-interop`、`lakehouse`、`agent-mirage`；现行另迁出 `collaboration-canvas` 与 `imaging-viewer`，连同 L2 的 `drg-cn` 与 `remote-distribution` 共 8 项可删插件）。
- **Wave 2 前端功能模块对齐（`apps/web/src/`）**：原平铺目录 `apps/web/src/app/` 已彻底退役并由边界门禁禁止回流，整体收敛为共享 `shell/`（`AppRail`、多空间导航、`workspace-shell.tsx`、公共写意图恢复与 UI 桥接）+ 11 个按域对齐的 `features/*`（`outpatient`、`inpatient`、`diagnostics`、`pharmacy`、`billing-drg`、`cds`、`simulation`、`assistant`、`voice`、`settings`、`data-governance`）+ 现行 4 个按需懒加载 `plugins/*`（`collaboration-canvas`、`imaging-viewer`、`lakehouse`、`remote-distribution`），并在设置中心提供 `modulesAndPacks` 与 `artifactRemotes` 等装配管理页。

### 2. 单 SQLite 表所有权与跨模块通信铁律

1. **100% 一表一主（Table Ownership）**：[table-ownership.ts](../../../../apps/server/src/kernel/table-ownership.ts) 为 operational SQLite 中全部活跃迁移表及运行时前缀表（如 `pi_*`）登记唯一归属（`kernel` 或唯一业务模块）。除 `kernel` 共享基础表外，任何模块禁止直接读写或 `JOIN` 他人私有表。
2. **事务内强一致走显式 Port + 共享 `UnitOfWork`**：需要单事务原子提交的跨模块协同（如开单联动计费、发药扣库存）通过对方在 `PortRegistry` 注册的同步 Port 协同，并共享 `CommandExecutor` 当前 `<1s` `BEGIN IMMEDIATE` 事务上下文，完整保持幂等回执与乐观锁语义。
3. **异步解耦联动走持久 Outbox（首期含 `DomainEventBus`，现行已退役）**：LIS/RIS/病理模拟解析、湖仓同步等跨模块副作用首期经 `DomainEventBus` + `OutboxHandlerRegistry` 消除 `runtime.ts` 中的手工互耦回调与内联业务 SQL；后续零订阅 `DomainEventBus` 已退役，现行统一经持久 Outbox 与 `PortRegistry` 窄端口分发。

### 3. 双轨包管理、诚实模块开关与受管安全重启回退

清晰分离**代码功能模块**与**声明式数据包**两套加载机制：

- **代码功能模块（`ModuleHost` + 静态白名单懒加载）**：每个模块导出声明式 `ModuleDefinition`（首期为单阶段 `register()` 与单一 `dependsOn`，现行已演进为 `register` / `link` / `start` 三阶段与 `requiredDependencies` / `optionalDependencies`）。启动时由 [module-host.ts](../../../../apps/server/src/kernel/module-host.ts) 依据 `.data/runtime-assembly.json` 做依赖图拓扑排序校验（存在环、越层或缺失依赖立即拒绝启动）；可选插件（首期 5 项，现行扩展为 `drg-cn`、`remote-distribution`、`voice`、`fhir-interop`、`collaboration-canvas`、`imaging-viewer`、`lakehouse`、`agent-mirage` 共 8 项可物理删除插件）经静态显式白名单按需动态 `import()` 装配，未启用时由 `ModuleHost` 统一返回 `503 MODULE_DISABLED`（首期挂于 `app.ts`）；严禁扫描运行任意未知第三方 JS 插件。
- **诚实模块开关契约**：首期在服务端与前端 `modulesAndPacks` 设置页将 `core` 与 `domain` 模块锁定为 ON、仅允许切换 5 个 `optional` 插件；现行已演进为 8 个可删 `optional` 插件开关，并在 `specialist-lite` / `live` 预设中支持按切片裁剪领域模块（全院设置页仍保持必选模块锁定）；保存前执行依赖拓扑校验并阻断破坏依赖链的关闭操作。
- **声明式数据包（`DataPackManager`）**：由 `@clinmesh/data-foundation` 管理五类分层数据包（Reference、Hospital Configuration、Knowledge、Case Pack / Dataset Package、Environment Bundle）的发现、校验、激活、切换与回滚（细则归[数据底座与黄金病例治理决策](2026-12-01-data-foundation-and-golden-case-governance.md)）；数据包切换支持免重启热应用到**新 `Epoch`**，保持既有 `Epoch` 快照冻结不变。
- **受管安全重启与 `last-known-good` Safe-Mode Rollback**：修改代码模块开关后写盘至 `.data/runtime-assembly.json` 并展示“待重启生效”横幅；在受管本机运行器（[development-processes.ts](../../../../scripts/dev/development-processes.ts) 与 `dev-lan.ts`）下支持一键安全重启——排空请求并关闭 SQLite 连接后以约定的 `exit code 75`（`SUPERVISED_RESTART_EXIT_CODE`）退出，由父进程经 Windows Job Object 清理并仅拉起受管服务端进程，无监督进程时提示标准重启命令。若新启用的可选模块在重启装配阶段失败，`ModuleHost` 自动回滚至上一次验证通过的 `last-known-good` 快照降级启动，并在设置页明确展示 `bootRollback` 失败模块与原因。

### 4. 机械化 AST 架构门禁

[verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 已升级为基于 TypeScript AST 的静态依赖图与 SQL 表所有权扫描门禁并纳入 `pnpm verify:boundaries` 与 `pnpm check`：

- 守卫 6 个共享包严格 DAG（含 `@clinmesh/data-foundation` 禁依赖 Mirage/Hono/React、`@clinmesh/agent-mirage` 不反侵入底包）。
- 守卫后端模块 L1–L4 单向分层（首期 16 模块，现行已扩展为 20 模块、54 条跨模块外键棘轮与 0 条跨世界导入门禁）、零循环依赖、零跨模块深层内部文件导入（仅允许 `index.ts` 与 `ports.ts`）、`modules/*/domain/` 零框架/SQLite/环境变量依赖，以及禁止 `apps/server/src/application/` 或 `apps/web/src/app/` 回归。
- 静态解析全部 `apps/server/drizzle/*.sql` 活跃表与 `table-ownership.ts` 清单确保 100% 覆盖无幽灵表，并扫描服务端 SQL 字符串字面量拒绝任何模块跨界访问非己有表，同时守卫 `apps/web/src/features/*` 11 个规范功能模块边界；生产运行时源码（`apps/server/src/**`、`apps/web/src/**`、`packages/*/src/**`）禁止引入基准测试、文档门户与本地开发启动器及生产产物自动验证门禁见[生产构建剥离开发期工具、产物隔离门禁与内置助手及 BYOK 模型用量统一记账](2026-12-08-prod-dev-tools-stripping-and-assistant-usage-ledger.md)。

## Alternatives considered

- **切回早期分支（`refactor/next-gen-modular-his`）**：会丢弃主干已验证的完整住院/手术/PCI/DRG、十岗位临床工作流、交互式本体门户与测试积累，且边缘体积裁剪约束与本地数据治理湖仓方向冲突。
- **将全部后端临床域拆成 15–20 个顶层 `packages/*` 子包**：会为共享同一 SQLite 事务边界的紧密临床域引入高昂的 `tsconfig`/构建/循环依赖维护税，双层拓扑（6 个跨端共享包 + 服务端模块目录，首期 16 模块、现行 20 模块）收益比更高。
- **仅新增 `data-foundation` 模块而不重构既有服务端与前端平铺结构**：无法消除旧服务大泥球、循环引用与表越界访问，模块化装配与设置页开关会被隐式耦合阻断。
- **允许运行期从目录自动发现并动态加载任意第三方 JS 插件**：在医疗仿真与高危命令审批场景下会破坏静态类型契约、依赖图门禁与安全信任边界。

## Consequences

- **可机械验证的真实边界**：跨包 DAG、服务端模块化分层（首期 16 模块，现行 20 模块）、零 `domain/` 平台依赖、100% SQLite 表所有权及前端 11 个 `features/*` 与 4 个 `plugins/*` 边界全部由 `pnpm verify:boundaries` 与 `pnpm check` 自动守卫，防止大泥球回潮。
- **按需装载且故障可自愈**：重型或实验性可选插件（首期 5 项，现行扩展为 8 项可物理删除插件，见文首注）严格隔离在可选模块边界后，核心 HIS 启动不强依赖外部原生扩展，且任意可选模块装配异常可自动回滚到 `last-known-good`。
- **新增约束与维护纪律**：新增或重构任何业务表时必须同步登记 `table-ownership.ts`；新增跨模块同步协同必须声明显式 `PortToken` 并严守 L1→L4 单向分层；跨进程重启与数据目录清理继续遵守先关闭 SQLite 连接再退出的 Windows 句柄安全约定。
