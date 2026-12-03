# Agent Note: ClinMesh 智能体原生应用平台目标架构

Status: proposed

## Problem

ClinMesh 已建成双层模块化单体（6 个共享包、16 个服务端模块与 11 个前端域）、统一数据底座（`Data Catalog`、声明式医院配置包、可选 `DuckLake` 湖仓与 `clinmesh.pack.v1` 离仓分发）、可插拔纯数据 `Disease Pack` 平台，以及基于 `pi-durable` 的内置 `Clinician Assistant`（含轻量 HTML/SVG `Generative Widget`、SQLite `Assistant Artifact` 与可选 `Open Artifact` 工作室）。随着专病管理、队列分析、个人临床工作台与科研探索需求增多，当前形态暴露出四类结构性缺口：

1. **会话内展示产物与持久多页应用之间缺少清晰分层**：对话内瞬时 `Generative Widget` 适合单轮交互分析，文件型 `Assistant Artifact` 与 `Open Artifact` 适合独立文档／幻灯片／表格，但三者都不是具备独立导航、受控数据绑定、版本演进与跨 `Epoch` 留存的多页临床或分析应用；若强行将流式对话 UI 塞入文件型产物或低代码黑盒，反而会破坏各自职责边界。
2. **原生 React 体验、Agent 编码自由度与医疗零信任安全存在三角张力**：纯低代码 JSON 拼接很快触及交互天花板；直接用 Module Federation 将未审计 AI 生成代码加载进主线程会暴露会话 Cookie、宿主 DOM 与 `/api/his/v1` 写接口；纯传统 iframe 又难以承接医院级原生工作台与受控审批交接。
3. **分析型查询缺少语义层、聚合协调与临床只读放开**：现有可选 `ClinicalLakehouseStore` 仅支持单表结构化查询且路由硬限 `administrator`，缺少针对实时 HIS 读视图与湖仓宽表的确定性语义编译、查询合并、快照感知缓存与血缘回传，也容易引发“预聚合均值再平均”等口径错误。
4. **缺少面向生成式应用的体检观测、安全导入导出与规则隔离机制**：应用跨 `Epoch` 留存、随数据包升级失效、跨实例移植分享时，必须防止夹带患者临床行数据或 `Case Truth`，防止导入即提权，且严禁编辑应用时顺带改写受 `Activation Gate` 守门的 `Disease Pack` 临床规则。

## Proposal

在不另建独立微服务、坚持单进程 TypeScript 模块化单体与既有临床安全内核的前提下，规划 **ClinMesh 智能体原生应用平台（Agent-native Application Platform）** 目标架构，并以 [Issue #650](https://github.com/CaiZongyuan/clinmesh/issues/650)（OpenUI Lang 1.0 声明式流式 GenUI）作为先行共享渲染基座。本提案拥有长期目标边界与格式预留，各阶段进入实施前须按 [GitHub Issue 规则](../../../engineering/agents/issue-tracker.md) 建立正式 spec 票并在交付后转写为当前合同与 `implemented` Note。

### 1. 四能力正交协同与「源码即应用 + 双信任域原生 React」架构

平台坚持四类交互与产物载体各司其职、互不替代：

| 载体 | 定位与职责 | 承载形态 | 临床读写边界 |
| --- | --- | --- | --- |
| **Clinical Application** | 专病中心、个人工作台、队列分析器的持久多页骨架、导航、数据绑定与业务列表 | 原生 React 19 宿主（受信）+ 可选隔离编译 TSX 沙箱（AI 即时生成） | 受信原生组合页可绑定白名单草稿与高危审批 `Command`；沙箱 React 默认严格只读 |
| **Generative Widget（OpenUI / HTML）** | `/chat` 与应用内嵌 App Agent 的流式 Intelligent UI，以及可一键钉选到应用页面的轻量动态区块 | OpenUI Lang 1.0 原生 React 渲染（无 iframe）与既有 HTML 沙箱 | 永久严格只读，零业务直写，不强行混入文件型 `agent_artifacts` |
| **Assistant Artifact & Open Artifact** | 独立持久化文件型成果（HTML/SVG/Markdown/Code 与 Slides/Docs/Sheets/Data/Page 富画布） | SQLite 版本链 + 既有隔离沙箱 / 可选 Open Artifact Daemon | 严格只读分析投影；可在应用中引用展示或承接分析快照做汇报导出 |
| **Analytical Query 与数据底座** | 为上述三者共同供血的受控只读分析引擎 | 服务端 DuckDB Node Neo + HIS 读视图（+ 浏览器按需 DuckDB-Wasm） | 严格只读、OBO 按当前 Actor 鉴权、`Case Truth` 硬隔离 |

围绕“整体应用尽量使用原生 React，同时守住医疗安全零信任”，采用**源码即应用 + 按信任等级双运行态**设计：

1. **统一源码工程形态（借鉴 Databricks AppKit、Dyad 与 Open Artifact）**：每个应用本质是一份结构化、版本受控的标准 React 工程资产（`manifest.json`、`queries/` 声明式分析定义、`src/` React 19 TSX 或受控组合配置、验证报告），`pi-durable` App Builder 通过受限文件／补丁工具增量编辑并执行 `tsc`、`oxlint`、静态安全检查与 esbuild 构建自愈闭环，随时可导出为干净源码而不被私有低代码黑盒锁定。
2. **运行态 A — 受信原生宿主（Host-Native React，零 iframe）**：承载 (a) 经仓库代码审查合入的官方／医院原生 React 专病与分析应用（随 Vite 与 TanStack Router 代码分割加载，共享 React 19、`@clinmesh/ui`、TanStack Query 与 `@ui-sdk/react`），以及 (b) 通过受 Zod 校验的 **App Manifest** 编排受信原生模块与 **OpenUI Lang 1.0** 动态区块的组合页面。因无未审计脚本执行，可安全运行于主线程并声明绑定 `hisOperationCatalog` 白名单动作（仅限只读查询、工作台深链跳转、非高危草稿或走既有 `Clinical Risk Tier` 高危确认门禁的 `Command`，服务端强制按 `App 声明权限 ∩ 当前 Actor 真实岗位权限` 求交）。
3. **运行态 B — AI 即时编写的隔离沙箱 React（对齐 MCP Apps SEP-1865 + esbuild 单包，Phase 4）**：当 Agent 需要自由编写自定义 React 19 TSX（如 CGM 动态血糖图谱或定制科研可视化）时，服务端用 esbuild 将其与受控本地 `@clinmesh/app-sdk`（语义 Token CSS、`@ui-sdk/web` / 轻量 React 原语、`Chart.js`、可选 `DuckDB-Wasm` 客户端）预编译为零外链单包产物，运行于沿用既有 `widget-runtime` 隔离模型的 opaque-origin `<iframe sandbox="allow-scripts">` + 严格 CSP 容器，并通过对齐 **MCP Apps（SEP-1865，`io.modelcontextprotocol/ui`）** 风格的 JSON-RPC `App Bridge`（`MessagePort`）代理只读数据查询、主题同步、深链跳转或唤醒 `Clinician Assistant` 走既有审批流，默认严格只读且零宿主 Cookie／DOM 访问。
4. **源码无痛毕业路径**：实验性沙箱 React 应用验证成熟后，因源码本来就是标准 React 19 TSX 与 `App Package`，可直接导出提 PR 经代码审查合入为受信原生宿主模块，无需重写。

### 2. 与 `Disease Pack` 及既有数据真源的正交边界

- **与 `Disease Pack` 单向消费分离**：[标准化专病智能体平台目标架构](2026-11-24-disease-specific-agent-platform.md) 定义的纯数据 `Disease Pack` 继续独占受 `Activation Gate` 考卷守门的临床触发条件、诊疗阶段、公式引用、指南主张、质控红线／黄牌与医嘱组套；专病 `Clinical Application` 仅作为上层多页展示、队列管理与随访编排外壳单向消费 `Disease Pack`、`Clinical Fact Ledger` 与分析视图，App Builder **永久禁止**在线改写临床规则或绕过考卷门禁。两者可在 `Environment Bundle` 中按版本配对装配。
- **不另建全量 Unified Resource Registry**：复用 [数据底座与黄金病例治理决策](../../implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md) 确立的既有真源分工（`Data Catalog` 管 `Data Asset` / 契约 / 血缘，`hisOperationCatalog` 管全部业务读写操作，`Clinical Lakehouse` 管分析宽表），仅在应用层建立面向 App 与 Agent 的薄只读绑定门面与声明式 **Analytical Query** 资产，避免与 FHIR `Resource` 或底层目录撞名与双写。

### 3. 融合 Open Data Studio 思想的分层数据分析架构

吸收本地优先 Lakehouse 实践，分析层坚持**单写主进程 + 确定性语义编译 + 分阶段前端加速**：

1. **单进程独占 DuckDB Node Neo + 串行队列**：由单一 Hono 服务端进程通过串行队列独占 `@duckdb/node-api`（DuckDB Node Neo）与 `DuckLake` 目录连接，对外暴露统一受控的 **Shared Semantic & Data API**，避免多进程直连写锁冲突；Web App、Dashboard、Agent 与未来可选 Marimo Notebook / Perspective Virtual Server 均消费同一受权接口。
2. **最小确定性 Semantic Compiler（Grain / Measure / Dimension / Filter）**：Agent 不直接拼接任意 SQL 字符串，而是提交声明式参数化 **Analytical Query**（`model`、`dimensions`、`measures`、`filters`、`orderBy`、`limit`），由服务端确定性编译器匹配正确粒度数据源（实时 HIS 读模型、`Clinical Fact Ledger` 或 Lakehouse Silver／Gold 宽表）生成安全 DuckDB SQL，杜绝预聚合均值再平均等统计错误；未来出现跨多事实表复杂关联需求时再评估引入 **Malloy** 或 **WrenAI（DataFusion MDL）**。
3. **Query Consolidation、Snapshot-Aware Cache 与 Query Profile**：借鉴 **Mosaic Coordinator** 将同维度多指标卡片合并为单次扫描；缓存键强绑定 `DuckLake Snapshot ID（或活跃 Epoch 版本）+ Query/App Manifest Hash + Filters + Role Scope`，防止切换 Epoch 或数据更新后读到过期缓存；支持按需返回 `EXPLAIN ANALYZE` 剖析、样本量 N、缺失计数与 `Data Lineage`；鉴于 DuckDB Node Neo 的 Arrow 接口限制，前期统一返回有界 JSON，后续按需演进 Arrow IPC。
4. **治理与 Context Engineering as Code**：借鉴 `DataFoundry` 与 `nao`，每次分析查询在服务端强绑定 `Actor + Workspace + Epoch + Data Source + Query Policy + Audit Log`，按 `Data Classification` 向临床岗位放开受控只读脱敏视图（仍硬隔离 `Case Truth` 与原始管理员表）；将 `schema/`、`metrics/`、`verified-queries/` 与 `skills/` 版本化并配确定性 Verifier。
5. **分阶段引入交互分析引擎**：Phase 1–2 复用既有 `Chart.js` 与 `@clinmesh/ui`；Phase 3 按需引入 **`uwdata/mosaic`**（支持同时下推 DuckDB Server 与浏览器 **DuckDB-Wasm** 授权 Parquet 切片，参考 **`sqlrooms/sqlrooms`** 的 React + DuckDB-Wasm 协作分析范式）、**`perspective-dev/perspective` Virtual Server**（把 Pivot 配置下推为 DuckDB SQL，避免百万行全拉进浏览器内存）、**Vega-Lite** 声明式图表规范导出以及经 HTTP API 对接的可选 **Marimo** 科研 Notebook。

### 4. 应用生命周期、三层质量分析与双轨导入导出

- **跨 `Epoch` 留存与三档共享**：应用定义（Manifest、源码与版本链）归属 **`Workspace`**（跨 `Epoch` 持久留存，重置仿真不丢失），但运行态查询与操作永远实时锁死当前活跃 **`Epoch`** 与当前 `Actor` / `Practitioner Role`；共享治理对齐现有身份模型分为 **`built-in`**（官方只读模板，支持 Fork）、**`personal`**（`Workspace + Actor` 私有，本人经校验后发布自用）与 **`workspace`**（工作区共享，可指定允许可见的 `Practitioner Role` 白名单，须 `administrator` 审批发布）。
- **三层 App 质量分析闭环**：
  1. **发布前静态体检（App Validator）**：校验 Manifest Schema、声明权限与 `hisOperationCatalog` 白名单一致性、数据绑定可达性、OpenUI AST 预算、沙箱静态安全扫描（零外链／零非法写）与结构化版本 **Diff**；
  2. **运行期观测（App Telemetry）**：复用既有审计与 `Dev Watchdog` 思路，按版本聚合访问频次、查询耗时／错误率、渲染异常与 Agent 编辑回滚率（纯结构化技术指标，零 PHI 与模型推理原文）；
  3. **上游变更影响面分析（Impact Analysis）**：Phase 1 即在 Manifest 预留依赖版本声明，当 `Hospital Configuration Pack`、`Disease Pack`、`Dataset Package` 或 OpenUI `libraryVersion` 升级时自动扫描受影响应用与失效绑定，支持一键交由 App Builder 迁移修复。
- **双轨导入导出与 Fail-Closed 门禁**：
  1. **便携定义包（`App Package`）**：扩展 `clinmesh.pack.v1` 新增第 7 类 `packKind: 'app-package'`，打包 App Manifest、声明式页面、可选沙箱源码、`Analytical Query` 定义、依赖声明与 SHA-256 校验清单，**强制剥离一切患者临床行数据、`Case Truth`、命令回执与凭据**；原生支持本地文件导入导出、现有四类 `Artifact Remote` 推送拉取以及被 `Environment Bundle` 整套锁定复现；
  2. **离线视图快照导出**：独立于定义包，支持将脱敏／合成数据的单页分析视图或表格导出为离线文件（延续既有零外链 CSP、临床免责声明与数据出处头的静态 HTML / Markdown / CSV / JSON），严禁导出未脱敏真实 PHI；
  3. **Fail-Closed 导入流程**：任何外部导入的 `App Package` 先经 SHA-256、Schema、依赖兼容与沙箱静态安全预检并展示风险差异报告，确认后一律先落为当前用户的 **`personal` 草稿**，绝不自动以 `workspace` 共享态上线或继承高权限。

### 5. 模块化单体拓扑、五空间导航与分阶段路线

- **服务端与前端落位**：遵循 [模块化单体与双轨包加载决策](../../implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)，在 `#650` 中将 OpenUI 协议与预算常量放进 `packages/contracts`、渲染注册表先落 `apps/web/src/features/assistant/openui/` 并保留干净门面；Application Platform Phase 1 落地时，服务端在 **L4** 新增独立可选模块 **`applications`**（独占 `app_*` SQLite 表归属，接入 `ModuleHost` 静态白名单与 `last-known-good` 安全回滚，依赖 `identity` / `data-governance` / `agent-runtime`，可选消费 `lakehouse` / `case-simulation` 只读端口），前端新增第 12 个域 `apps/web/src/features/applications/`。
- **五空间 `AppRail` 导航**：保留现有 `/research` 临床科研空间不变，`AppRail` 扩展为 5 个主空间（`工作台 / 聊天 / 智能体 / 科研 / 应用`），新增 `/apps` 一级入口承载 App Gallery、运行态 App Host 与 App Studio（`AppSpaceId` 新增 `'apps'`）。
- **规范领域术语草案（随 Phase 1 落地同步转入对应公开 `GLOSSARY.md`）**：
  - **`Clinical Application`**（`system-agent`）：归属特定 `Workspace`、跨 `Epoch` 持久留存且版本受控的多页面交互应用（含受信原生 React 组合与隔离代码沙箱两种运行形态）；运行态严格绑定当前活跃 `Epoch`、`Actor` 与 `Practitioner Role`，不改写 `Disease Pack` 临床规则。`_Avoid_`: Plugin, Disease Pack, Generative Widget, Mini-HIS。
  - **`App Manifest`**（`system-agent`）：经 schema 校验的 `Clinical Application` 唯一声明式定义，描述导航、页面、模块／沙箱区块、数据绑定、所需权限声明与白名单 `Operation Surface` 动作；实际授权由服务端按当前 `Actor` 裁决。`_Avoid_`: Source code bundle, RBAC policy, Disease Pack manifest。
  - **`Analytical Query`**（`data-governance`）：绑定受权临床读模型或 `Clinical Lakehouse` 视图、带显式 `Data Lineage` 与参数契约的可复现声明式查询／队列／指标定义，永不暴露 `Case Truth` 或 `Hidden Fact`。`_Avoid_`: Raw SQL string, Unified Resource Registry, FHIR Resource。
  - **`App Package`**（`data-governance`）：按内容寻址打包的不可变应用便携包（`clinmesh.pack.v1` `app-package`），封装 `App Manifest`、页面与可选沙箱源码、`Analytical Query` 定义与版本依赖声明，严禁包含患者临床记录、`Case Truth` 或凭据。`_Avoid_`: Operational backup, Patient data export, Disease Pack。
- **分期演进路径**：
  - **Phase 0（先导基座）**：交付 [Issue #650](https://github.com/CaiZongyuan/clinmesh/issues/650)，落地 OpenUI Lang 1.0 声明式流式 GenUI 渲染内核与 ClinMesh 组件注册表。
  - **Phase 1（Application Platform 核心）**：L4 `applications` 模块、`/apps` 第 5 空间、App Gallery、App Manifest 版本管理、受信原生 React 宿主、最小静态体检与 `app-package` 导入导出基线。
  - **Phase 2（Agent App Builder & App Studio）**：基于 `pi-durable` 扩展 App Builder 工具与 App Studio 预览／Diff／发布／回滚闭环，支持从 `/chat` 将 OpenUI 动态块一键钉选进 App 页面。
  - **Phase 3（Data & Analytics Applications）**：接入确定性 Semantic Compiler、Query Coordinator、Snapshot-Aware Cache、临床岗位只读湖仓视图，并按需引入 Mosaic / DuckDB-Wasm（参考 SQLRooms）、Perspective Virtual Server、Vega-Lite 与可选 HTTP Marimo。
  - **Phase 4（Sandboxed Custom React Runtime）**：落地 esbuild 单包预构建 + 对齐 MCP Apps SEP-1865 的 JSON-RPC `App Bridge` 隔离运行态与源码毕业流程。
  - **Phase 5（Specialty Application Factory）**：将 `Disease Pack`、知识包、评测集与专病 `App Package` 在 `Environment Bundle` 层按版本成套装配复用。

## Alternatives considered

- **用纯低代码 JSON / OpenUI DSL 承载全部多页应用**：无法满足医院专病中心与科研工作台的高密度复杂原生 React 交互需求，很快撞上低代码表达上限。
- **采用裸 Module Federation 2.0 在主线程动态加载未审计 AI 生成代码**：共享宿主 Cookie、DOM 与 `/api/his/v1` 写会话，存在严重 XSS 与绕过临床审批的安全风险；仅适用于经人工代码审查合入的第一方受信模块。
- **采用 Shopify Remote DOM（Worker Reconciler）作为主渲染方案**：跨线程异步通信不支持同步 DOM 测量与高频交互，接入 Canvas、Chart.js、DuckDB-Wasm 与 Perspective 成本过高，且长期跟随 React 19 维护自定义 reconciler 债务重。
- **将 OpenUI 流式 Widget 强行并入 `agent_artifacts` 表并合并 `/research` 与 `/apps`**：OpenUI 的本质是对话内瞬时流式 Intelligent UI，强行按文件型 Artifact 管理会引入无谓迁移与误导导出；保留 `/research` 独立空间并与 `/apps` 并列，能减少既有路径心智破坏。
- **另建独立全量 Unified Resource Registry 并允许 Agent 直跑任意 SQL**：与已落地的 `Data Catalog`、`hisOperationCatalog` 及 `Clinical Lakehouse` 形成双真源冲突，且任意 SQL 极易引入聚合粒度错误与越权读表。

## Acceptance criteria

- 本提案作为智能体原生应用平台长期架构唯一 owner，覆盖原生 React 双信任域运行态、四能力协同边界、与 `Disease Pack` 分离、数据分析引擎、三层质量分析、`app-package` 导入导出、跨 `Epoch` 生命周期与五期演进路径，并同步登记于 [演进路线图](../../../ROADMAP.md)。
- 任一阶段进入实施前，须对照本提案在 GitHub 建立正式 spec 票（或父子票），保留 Manifest 依赖声明与 `app-package` 剥离临床数据等核心不变量，避免后期破坏兼容性。
- Phase 0（[Issue #650](https://github.com/CaiZongyuan/clinmesh/issues/650)）交付完成后，组件规格与 OpenUI 协议须按本提案落位于 `packages/contracts` 与清晰前端门面，不引入不可逆的文件型 Artifact 迁移耦合；后续各阶段合入主干后逐步将对应规范术语转入公开 [四上下文词汇表](../../../../GLOSSARY-MAP.md) 并补充 `implemented` Note。

## Risks

- **安全边界失守（沙箱逃逸或权限放大）**：须始终坚持未审计 AI 代码不入主线程、沙箱 React 严格只读、受信组合应用动作走 `hisOperationCatalog` 白名单与服务端 `App 声明 ∩ Actor 权限` 求交。
- **DuckLake 并发写锁与缓存陈旧**：须严守单进程串行队列独占 DuckDB Node Neo，以及缓存键强绑定快照／Epoch／角色作用域的约束。
- **导入导出夹带隐私数据或恶意代码**：须对 `app-package` 执行白名单结构打包（强制剥离患者行数据与 `Case Truth`），导入默认落 `personal` 草稿并执行 SHA-256 与静态安全扫描。
- **前端包体积与维护膨胀**：须按期惰性加载 OpenUI、DuckDB-Wasm、Mosaic 与 Perspective，关闭或未打开对应应用时主工作台零增量加载。
- **临床仿真边界混淆**：生成式应用与数据分析视图仍受 [两区数据合规红线](../../../DATA.md) 约束，用于仿真演示与研究分析，不替代经正式审批与临床验证的生产医疗软件。
