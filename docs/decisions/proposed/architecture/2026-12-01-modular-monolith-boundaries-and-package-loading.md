# Agent Note: 模块化单体垂直边界、单库表所有权与双轨包加载装配架构

Status: proposed

## Problem

当前 `main` 分支虽然在[系统范围与拓扑](../../../architecture/system.md#31-模块化单体)中声明采用模块化单体，但源码层面尚未形成可机械守卫的真实模块边界：

1. **后端业务服务与路由高度平铺耦合**：`apps/server/src/domain/` 目录尚未建立，142 个服务端业务与场景文件（约 5.8 万行）全部平铺在 `apps/server/src/application/`，其中 [workflow-service.ts](../../../../apps/server/src/modules/outpatient/application/outpatient-service.ts)（4,558 行）直连 26 个同级服务与 5 个 SQLite 模块，[inpatient-service.ts](../../../../apps/server/src/composition/inpatient-service.ts) 与住院子文件间存在 24 对双向循环引用，[app.ts](../../../../apps/server/src/app.ts)（3,721 行）集中承载 275 条路由，[runtime.ts](../../../../apps/server/src/runtime.ts) 通过手工回调与内联 SQL 编排跨领域联动。
2. **机械边界门禁对服务端内部失效**：[verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 仅校验跨 workspace 包方向，其 `apps/server/src/domain` 规则当前命中 0 文件，对 `apps/server` 内部跨模块深层导入、跨表直查或业务层依赖 Hono/SQLite 零守卫。
3. **前端功能页面与后端域错位**：`apps/web/src/app/` 存在 186 个平铺文件（含 102 个平铺的 `inpatient-*.tsx/ts`），缺少与后端垂域对齐的功能模块边界与设置页装配入口。
4. **缺少统一的模块与数据包引入装配机制**：随着引入统一数据底座、医院配置包、科研湖仓与可选 Mirage 探索适配层，系统需要清晰区分“代码功能模块装配”与“声明式数据包加载”，并支持在设置界面安全启用、切换与受控重启，防止误配可选模块导致实例无法启动。

## Proposal

以当前 `main` 分支（单进程本地 Node.js + 本地 SQLite、零强制外部常驻服务）为唯一演进基线，不回切或套用 Cloudflare Workers Free 体积裁剪约束，一次性确立完整的模块化单体边界宪章与双轨包加载架构，并按两波实施（Wave 1 完成 `packages/*` + `apps/server` 彻底模块化，Wave 2 对齐收敛 `apps/web` 功能模块）。

### 1. 双层模块化单体物理拓扑

- **跨应用共享与独立平台引擎（`packages/*`，6 个包，严格 DAG）**：
  - 保留既有 `@clinmesh/contracts`（按业务与平台域拆分子路径入口）、`@clinmesh/core`（无平台依赖领域纯函数）、`@clinmesh/ontology`（11 模型本体内核）与 `@clinmesh/ui`（独立视觉原语与 `@ui-sdk/react` 桥接）。
  - 新增 **`@clinmesh/data-foundation`**：独立的数据目录、契约、存储抽象与按需 Lakehouse 治理引擎（同时被 `apps/server`、`apps/cli`、离线摄取脚本与 `apps/docs` 直接消费，不依赖 HIS 服务端启动）。
  - 新增可选 **`@clinmesh/agent-mirage`**：建立在 `@clinmesh/data-foundation` 与 `OperationClient` 之上的可选 Mirage VFS 与虚拟 CLI 投影适配包，不进入核心 HIS 启动强依赖。
- **后端薄技术内核（`apps/server/src/kernel/`，零临床规则）**：仅收敛 SQLite 连接与共享 `UnitOfWork`、`CommandExecutor`、`FhirRepository` 与 R5 能力注册、`OutboxDispatcher` 与类型化 `DomainEventBus`、`Workspace`/`Epoch` 隔离基元以及 `ModuleHost`。
- **后端 12 个垂域模块（`apps/server/src/modules/<id>/`，4 层严格单向 DAG）**：每个模块自包含 `index.ts`（唯一公开门面）、`ports.ts`（显式跨模块端口）、`domain/`（纯规则与状态机）、`application/`（用例编排）、`infra/`（私有表仓储）、`http/`（子路由注册）与 `module.ts`（模块清单与装配入口）：
  - **L1 基础与配置层**：`identity`（认证、岗位、Membership、Agent Grant）、`hospital-catalog`（**Hospital Configuration Pack** 加载与本院目录/组织/床位/价目，消费 `ReferenceProviderPort`）、`data-governance`（挂载 `@clinmesh/data-foundation`、资产目录 API、**Case Source** 导入与湖仓同步）。
  - **L2 临床核心层（同层互调只走显式 Port 或 Domain Event，消除循环引用）**：`diagnostics`（共享 `ClinicalRequestKernel` 与检验/功能检查/影像/病理）、`pharmacy`（门诊处方、住院医嘱药事、药事安全、库存与医嘱组套）、`billing`（共享收退款、医保、住院结算与可插拔中国 `drg-cn` 子能力）、`cds`（确定性评分、风险评估、双层质控与指南检索，仅经只读 `ClinicalReadPort` 读数，绝不反向依赖门诊/住院）、`outpatient`（挂号、分诊、问诊、病历、门诊诊断与完诊门禁）、`inpatient`（入院、床位、转科、手术与 PCI、出院召回与病案归档）。
  - **L3 仿真与病例编排层**：`case-simulation`（**Golden Case** / **Case Pack** 编译物化、**Case Run**、**Case Truth** 硬隔离、**Patient Persona**、**Epoch** 重置重放与 LIS/RIS/病理模拟器）。
  - **L4 智能交互与可选适配层**：`agent-runtime`（`pi-durable` 会话、经 `OperationClient` 投影 `hisOperationCatalog` 工具、**Assistant Artifact** / `OpenArtifact`、模型用量与恢复、患者代理问诊）、`voice`（可选语音模块）；另置只读 `fhir-interop` 薄 HTTP 投影适配器，并按配置经 `ModuleHost` 装配可选 `@clinmesh/agent-mirage`。
- **Wave 2 前端功能模块对齐（`apps/web/src/`）**：收敛为共享 `shell/`（`AppRail`、多空间导航、统一布局）+ 按后端域对齐的 `features/<domain>/`（拆解 102 个平铺 `inpatient-*` 文件）+ 设置中心装配界面与未来数据治理空间槽位。

### 2. 单 SQLite 表所有权与跨模块通信铁律

1. **一表一主（Table Ownership）**：operational SQLite 中除 `kernel` 拥有的共享基础表（`fhir_*`、`workspace*`、`command_*`、`audit_*`、`action_trace`、`outbox_event`、`schema_migration`）外，其余业务表必须登记于机器可校验的归属清单并绑定唯一归属模块；禁止任何模块直接读写或 `JOIN` 他人私有表。
2. **事务内强一致走显式 Port + 共享 `UnitOfWork`**：需要单事务原子提交的跨模块协同（如开单联动计费、发药扣库存）通过对方公开的同步 Module Port 协同，并共享 `CommandExecutor` 当前 `<1s` `BEGIN IMMEDIATE` 事务上下文，完整保持幂等回执与乐观锁语义。
3. **异步解耦联动走类型化 Domain Event + 持久 Outbox**：LIS/RIS/病理模拟解析、湖仓同步、后续知识更新等跨模块副作用一律发布类型化 Domain Event 并经 Outbox 分发，彻底移除 `runtime.ts` 中的手工互耦回调与内联业务 SQL。

### 3. 双轨包管理、设置界面装配与安全重启回退

明确分离**代码功能模块**与**声明式数据包**两套加载机制：

- **代码功能模块（`ClinMeshModule` / `ModuleHost`）**：每个模块导出声明式 `ModuleDefinition`（`id`、`tier: 'core' | 'domain' | 'optional'`、`dependsOn`、`ownedTables`、`providesPorts`、`consumesPorts`、`registerRoutes`、`registerOutboxHandlers`、`registerEventHandlers`、`healthCheck`）。启动时由 `ModuleHost` 依据当前 **Runtime Assembly Profile** 与 **Hospital Configuration Pack** 的 `enabledModules` 做拓扑排序校验（存在依赖环或缺失必选依赖立即拒绝启动）；核心模块静态引入，重型可选模块（`drg-cn`、`voice`、`lakehouse`、`agent-mirage`）通过**静态显式白名单 + 懒加载动态 `import()`** 装配，未安装时优雅降级；**禁止扫描运行任意未知第三方 JS 插件**。
- **声明式数据包（`DataPackManager`）**：由 `@clinmesh/data-foundation` 统一管理五类分层包（**Reference Data Package**、**Hospital Configuration Pack**、**Knowledge Package**、**Case Pack** / **Dataset Package** 及组合清单 **Environment Bundle**）的发现、校验安装、激活、切换与回滚生命周期（细节归[数据底座与黄金病例治理提案](2026-12-01-data-foundation-and-golden-case-governance.md)）。
- **设置界面可视化装配与两级生效**：
  - 设置页读写本机持久化的 **Runtime Assembly Profile**（`.data/runtime-assembly.json` 或目录库 `runtime_assembly_profile`），绝不修改 Git 跟踪文件。
  - **数据包切换**支持免重启热应用到**新 `Epoch`**（保持既有 `Epoch` 快照冻结不变）。
  - **代码模块开关**保存前执行实时依赖拓扑校验（如尝试关闭被依赖模块时阻断并展示依赖链），写盘后显示“待重启生效”横幅；在受管本机运行器下提供一键安全重启（排空在途请求并持久化 `pi-durable` 检查点后按新装配重启），无进程管理器时提示标准重启命令。
  - **启动失败安全回退（Safe-Mode Rollback）**：若新启用的可选模块在重启装配阶段失败，`ModuleHost` 自动回滚至上一份已知可启动快照（`last-known-good`）降级启动，并在设置页明确报告失败模块与原因，避免实例锁死。

### 4. 机械化架构门禁

将 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 升级为基于 TypeScript AST（或 `dependency-cruiser`）的静态依赖图门禁并接入 `pnpm check`：

- 强制禁止任何模块导入其他模块除 `index.ts` 与 `ports.ts` 外的内部文件。
- 强制禁止 `modules/*/domain/` 导入 Hono、SQLite 驱动、Drizzle 或环境变量，强制禁止 L1/L2/L3 反向依赖上层模块与任何模块环。
- 校验 operational SQLite 表归属清单覆盖 100% 非 Kernel 业务表，且仅归属模块的 `infra/` 层允许直接引用对应表名。

## Alternatives considered

- **切回已关闭的 `#585` 重构分支（`refactor/next-gen-modular-his`）**：会丢弃当前 `main` 上已验证的完整住院/手术/PCI/DRG、十岗位临床工作流、交互式本体门户与测试积累，且 Cloudflare Workers Free `< 3 MiB` 约束与本地数据治理湖仓方向冲突。
- **将全部 12 个后端临床域拆成 15–20 个顶层 `packages/*` 子包**：会为共享同一 SQLite 事务边界的紧密临床域引入高昂的 `tsconfig`/构建/循环依赖维护税，双层拓扑（跨端引擎入 `packages/*` + 后端垂域入 `apps/server/src/modules/*`）收益比更高。
- **仅新增 `data-foundation` 模块而不整理现有 HIS 服务端耦合**：无法消除 `workflow-service.ts`、`app.ts` 与 `inpatient-service.ts` 的既有大泥球和循环依赖，后续模块开关与医院配置解耦仍会被旧耦合阻断。
- **允许运行期从目录自动发现并动态 `import` 任意第三方 JS 插件**：在医疗仿真与高危命令审批场景下会破坏静态类型契约、依赖图门禁与安全信任边界。

## Acceptance criteria

- 12 个后端垂域模块、薄 `kernel/` 与 `@clinmesh/data-foundation` 边界落地，原平铺 `apps/server/src/application/` 与 3,721 行单体 `app.ts` 清零或收敛为极薄入口。
- 机械化 AST/依赖图门禁纳入 `pnpm verify:boundaries` 与 `pnpm check`，零跨模块深层导入、零 `inpatient` 双向循环引用、零 `domain/` 平台依赖，且表归属清单校验通过。
- `ModuleHost` 拓扑校验、可选模块懒加载降级、设置页 **Runtime Assembly Profile** 持久化、数据包按新 `Epoch` 热切换、代码模块重启提示以及 `last-known-good` Safe-Mode Rollback 全部具备自动化集成测试覆盖。
- 既有门诊、住院、PCI、DRG、FHIR R5、Agent CLI 与 Playwright 端到端旅程在模块化迁移后零回归。

## Risks

- **大面积文件搬迁导致短期回归面扩大**：按分层自底向上分切片迁移（先 `kernel/` + 门禁骨架 + L1 `identity`/`hospital-catalog`/`data-governance`，再逐个迁移 L2 `diagnostics`/`pharmacy`/`billing`/`cds`/`outpatient`/`inpatient`，最后 L3/L4），每切片保持 `pnpm check` 全绿，避免一次性大改难以定位故障。
- **历史持久回执与迁移兼容性**：模块重组与表归属整理不得破坏既有 `apps/server/drizzle/` 迁移序列、历史 `command_receipt` 反序列化兼容以及[存储与事务](../../../architecture/storage.md)的 `BEGIN IMMEDIATE` 性能预算。
- **设置页一键重启在 Windows 本地进程树中的句柄残留**：受管重启必须复用 [scripts/dev/development-processes.ts](../../../../scripts/dev/development-processes.ts) 的 Windows Job 清理与先关 SQLite 连接约定，防止旧进程锁文件触发 `EBUSY`。
