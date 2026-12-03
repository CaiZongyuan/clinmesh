# Agent Note: ClinMesh 智能体原生应用平台

Status: implemented

## Problem

ClinMesh 已建成双层模块化单体、统一数据底座、纯数据 `Disease Pack` 平台与基于 `pi-durable` 的内置 `Clinician Assistant`（含 OpenUI Lang 1.0 流式 `Generative Widget`、HTML/SVG `Assistant Artifact` 与可选 `Open Artifact` 工作室），但在专病中心、自定义临床分析与个人多页工作台场景仍存在四类结构性缺口：

1. 对话内瞬时 `Generative Widget` 与文件型 `Assistant Artifact` 均不承载独立多页导航、结构化数据绑定、跨 `Epoch` 持久版本链与权限共享。
2. 原生 React 交互密度、Agent 自由编码能力与医疗零信任安全之间存在张力：纯低代码很快触及表达上限，主线程加载未审计 AI 代码会暴露 Cookie、DOM 与 HIS 写接口。
3. 现有湖仓接口仅面向 `administrator` 单表读取，缺少面向临床岗位只读放开的确定性语义编译（防“预聚合均值再平均”）、查询合并、快照感知缓存与开源专病队列配方。
4. 缺少面向生成式应用的静态体检、运行观测、上游依赖影响面扫描，以及禁止夹带患者行数据或 `Case Truth` 的 fail-closed 便携导入导出通道。

## Decision

在保持单进程 TypeScript 模块化单体、零独立微服务与统一临床安全内核的前提下，交付 **ClinMesh 智能体原生应用平台（Agent-native Application Platform）** 完整闭环：

1. **契约与模块边界**：
   - 在 [`packages/contracts/src/applications.ts`](../../../../packages/contracts/src/applications.ts) 定义 `clinmesh.app.v1` `App Manifest`、声明式 `Analytical Query`、`AppValidationReport`、`AppTelemetrySummary`、`clinmesh.app-package.v1`（并扩展 `packages/contracts/src/data-foundation.ts` 新增第 7 类 `packKind: 'app-package'` 与 `EnvironmentBundle.appPackages`）以及对齐 MCP Apps（SEP-1865，`io.modelcontextprotocol/ui@sep-1865`）的 `App Bridge` 协议常量。
   - 在后端 L4 新增独立可选模块 [`apps/server/src/modules/applications/`](../../../../apps/server/src/modules/applications/index.ts)（默认启用，共 17 个服务端规范模块与 6 个可选模块），通过 SQLite 迁移 [`0132_applications-platform.sql`](../../../../apps/server/drizzle/0132_applications-platform.sql) 独占 `app_definition`、`app_version`、`app_telemetry_event` 三表（归属 `workspace_id` 跨 `Epoch` 持久留存，登记于 [`table-ownership.ts`](../../../../apps/server/src/kernel/table-ownership.ts)），经 [`composition/applications-read-adapter.ts`](../../../../apps/server/src/composition/applications-read-adapter.ts) 只读投影当前活跃 `Epoch` 的 FHIR 临床视图并动态匹配专病 `Disease Pack`（零硬编码专病包 ID、零 `Case Truth`）。
   - 在前端新增 `AppRail` 第 5 主空间 **`/apps`**（保留 `/research` 独立存在，`AppSpaceId` 新增 `'apps'`）与第 12 个功能域 [`apps/web/src/features/applications/`](../../../../apps/web/src/features/applications/index.ts)，承载 App Gallery（`/apps`）、App Host（`/apps/:appId`）与 App Studio（`/apps/:appId/studio`），并在 `/chat` 的 OpenUI 卡片提供一键 **钉选到应用**（`POST /api/apps/v1/pin-openui`）。
2. **源码即应用与双信任域原生 React 19 运行态**：
   - **运行态 A — 受信原生宿主（`host-native`，零 iframe）**：通过受 Zod 校验的 `App Manifest` 编排原生 React 19 区块（`kpi-grid`、`chart` 含 Vega-Lite v5 导出、`data-table` 含 CSV 导出与缺失值 `"暂无记录"`、`pivot` 下推服务端 DuckDB、`openui` 嵌入 OpenUI Lang 1.0、`markdown` 与白名单 `action-bar`），声明操作在服务端按 `App 声明 ∩ hisOperationCatalog ∩ Actor 岗位` 求交并永久拉黑 `auth.*` / `agent.*`。
   - **运行态 B — 隔离编译 React 19 TSX 沙箱（`sandbox-tsx`）**：由 [`tsx-sandbox-compiler.ts`](../../../../apps/server/src/modules/applications/infra/tsx-sandbox-compiler.ts) 先执行静态安全扫描（拦截 `fetch`/`XMLHttpRequest`/`WebSocket`/`EventSource`/`sendBeacon`/`eval`/`Function`/`document.cookie`/`window.top`/`dangerouslySetInnerHTML`/`https://` 与未授权 import），再经服务端 `esbuild` 与内置虚拟 `@clinmesh/app-sdk` 预编译为零外链单文件 HTML（`< 512 KiB`、严格 CSP `connect-src 'none'` 与运行期网络锁），运行于 opaque-origin `<iframe sandbox="allow-scripts">`（[`sandbox-tsx-frame.tsx`](../../../../apps/web/src/features/applications/sandbox-tsx-frame.tsx)），仅经私有 `MessageChannel` 以 SEP-1865 JSON-RPC 2.0 代理只读 `clinmesh/query`、实时主题同步、站内导航与唤醒 `Clinician Assistant`；成熟应用支持一键 **导出源码毕业**（`GET /api/apps/v1/apps/:appId/export-source`）。
3. **单进程 DuckDB Node Neo 语义分析与开源专病队列**：
   - [`semantic-compiler.ts`](../../../../apps/server/src/modules/applications/domain/semantic-compiler.ts) 与 [`analytical-query-engine.ts`](../../../../apps/server/src/modules/applications/infra/analytical-query-engine.ts) 通过单进程串行队列独占 `@duckdb/node-api` 执行声明式 `Analytical Query`，`ratio` 指标强制使用 `SUM/NULLIF` 杜绝预聚合均值再平均；批量执行自动执行 **Query Consolidation**（同模型/维度/筛选合并单次物理扫描）与 **Snapshot-Aware Cache**（绑定 `Workspace + Epoch + Snapshot ID + Query Hash + Role`），并返回执行耗时、缺失计数与 `Data Lineage`。
   - Zone 1 登记 [`data/manifests/open-specialty-datasets.json`](../../../../data/manifests/open-specialty-datasets.json) 与 3 套开源专病队列配方（`open-specialty-diabetes-cohort`、`open-specialty-cardiovascular-cohort`、`open-specialty-ckd-cohort`），Zone 2 `.data/lake/` 通过 `specialty-data:prepare`（及运行期离线确定性兜底）物化为 DuckLake Parquet，并内置 4 套官方只读专病模板（支持一键 Fork 自定义）。
4. **App Builder 智能体、三档共享治理、三层体检与双轨导入导出**：
   - 在 `pi-durable` 中注册 7 个窄 App Builder 工具（`app_list`、`app_read`、`app_create_draft`、`app_upsert_draft`、`app_validate_draft`、`app_compile_tsx`、`app_run_analytical_query`，零暴露给 `patient-agent`）与由 [`clinical-playbooks.ts`](../../../../apps/server/src/modules/agent-runtime/domain/clinical-playbooks.ts) 统一维护的 11 份结构化 Clinical & App Builder Playbooks。
   - 共享治理区分 `built-in`（只读模板）、`personal`（私有草稿/个人发布）与 `workspace`（仅 `administrator` 可发布共享）；[`app-validator.ts`](../../../../apps/server/src/modules/applications/domain/app-validator.ts) 提供发布前静态体检、结构化版本 Diff、上游依赖影响面扫描与 `AppTelemetry` 观测；[`applications-service.ts`](../../../../apps/server/src/modules/applications/application/applications-service.ts) 实现带规范化 JSON SHA-256 校验的 `clinmesh.app-package.v1` 导出与 fail-closed 导入（强制剥离敏感字段并一律落为未发布 `personal` 草稿）以及离线零外链 HTML/CSV/Vega-Lite 快照导出。

## Alternatives considered

- **用纯低代码 JSON / OpenUI DSL 承载全部多页应用**：无法满足专病计算器与定制图谱的高密度 React 交互需求，仍保留双信任域 `host-native` + `sandbox-tsx` 互补分层。
- **采用裸 Module Federation 在主线程动态执行未审计 AI 代码**：会共享宿主 Cookie、DOM 与 `/api/his/v1` 写会话，违背医疗零信任安全边界；改为服务端 esbuild 预编译 + opaque-origin 沙箱 + 源码毕业路径。
- **采用 Shopify Remote DOM（Worker Reconciler）**：跨线程异步测量与 Canvas/Chart 生态兼容成本高且维护债务重。
- **允许 Agent 直接提交任意 SQL 字符串或在线修改 `Disease Pack` 规则**：易引发聚合口径错误、越权读表与绕过 `Activation Gate` 临床考卷门禁；坚持声明式语义编译器与 `Disease Pack` 单向只读消费隔离。

## Consequences

- ClinMesh 在不拆分微服务、不破坏既有 HIS 事务与 `Case Truth` 隔离的前提下，形成「`Clinical Application` + `Generative Widget (OpenUI/HTML)` + `Assistant Artifact` + `Analytical Query / DuckLake`」四层正交协作平台，并由真实 `glm-5.3-flash (low)` 双回合端到端构建验证、前后端 Vitest 与真实 Chromium Playwright E2E 守门。
- 浏览器端按需加速扩展（DuckDB-Wasm / Mosaic / Perspective Virtual Server / Marimo HTTP Notebook）保留为[演进路线图](../../../ROADMAP.md)后续可选增强，不在首期强绑主包体积。
- 新增第 17 个服务端模块（`applications`）、第 12 个前端域（`applications`）、第 7 类数据包（`app-package`）及迁移 `0132_applications-platform.sql`，均纳入 `verify:boundaries`、`lint:ui-consistency`、`table-ownership` 与迁移单测门禁。
