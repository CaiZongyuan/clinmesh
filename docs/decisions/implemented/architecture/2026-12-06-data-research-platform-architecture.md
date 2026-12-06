# Agent Note: Agent-native 医疗数据工作室、虚拟患者管理台与临床科研平台架构

Status: implemented

## Problem

ClinMesh 已在双层模块化单体（原 17 个后端模块 + 6 个共享包）、统一数据底座（`@clinmesh/data-foundation`、Data Catalog SQLite、可选 DuckLake 湖仓与离仓分发）与智能体原生临床应用平台（`/apps`、DuckDB 语义分析、OpenUI 与可选 `Open Artifact`）上积累了底层原语，但在演进为完整的医疗数据治理、拟真患者管理与 Agent 原生临床科研闭环时存在六项结构性缺口：

1. **真实观测数据与合成演示数据混写导致潜在标签泄漏**：早期专病队列将基于 `diabetes_outcome` 派生的合成 HbA1c、eGFR 与用药字段混入 NIDDK Pima 队列却标为 `public-deidentified` / `open-dataset`，CKD 队列全量合成，心血管队列在下载失败时静默回退合成数据，在科研分析与模型训练场景下不可接受。
2. **数据用途策略缺少统一执行层与真实性正交元数据**：[数据底座与黄金病例治理决策](2026-12-01-data-foundation-and-golden-case-governance.md)一期有意暂缓了运行期 `llmEgress` 评估与拦截，且 `clinmesh.asset.v1` 尚未拆分 `Data Nature`、`Field Derivation` 与 `Data Usage Policy`；同时需避免过度严苛的默认硬拦截制约本机研发与自建算力场景。
3. **缺少面向科研与评测的两类核心临床数据投影格式**：系统已拥有实时评分用的 `Clinical Fact Ledger` 与命令级 `Action Trace`，但尚未沉淀跨 `Epoch` 不可变的患者纵向只读投影包（`Patient Record Snapshot`）与涵盖医生改写纠偏信号（`Staged Draft` 人工修改 Diff）、审批因果和 `pi-durable` 用量统计的轻量协作轨迹（`Collaboration Trajectory`）。
4. **虚拟患者构建与合成数据管理分散，缺乏统一工作台**：既有仿真患者库、Persona 编辑、`Case Truth` 核对与素材准备分散在不同页签，尚未把真实开源临床骨架（如 MIMIC-IV Demo / PMC-Patients）与仓内中文本土化身份及 `990000` 合成身份证能力组合为直观统一的三段式虚拟患者管理台。
5. **分析计算耦合在应用模块，探索可视化引擎尚未实测定型**：`AnalyticalQueryEngine` 与单串行 DuckDB 队列原耦合于 L4 `applications` 模块；Vega-Lite、Perspective（Virtual Server）与 Mosaic 需在同一安全查询网关与真实数据基准下完成性能、主包零增量与 Agent 生成对比。
6. **科研情报、统一计算、独立校验与临床协作评测闭环尚未打通**：原 `/research` 空间仅含合成患者列表与 CSV 导出，缺少融合外部免费学术源与 58 份离线医学指南的检索追踪、按需持久化本地计算运行时、跨 `Epoch` 不可变科研复现包与独立校验门禁，以及基于冻结病例的三组人机对照评测与受控 Skill 回归门禁，且探索性科研知识必须与临床 `Knowledge Claim` / `Disease Pack` 保持绝对隔离。

## Decision

在坚持单进程 TypeScript 模块化单体（零微服务、零重型常驻中间件）、默认临床工作台零增量开销与统一安全内核的前提下，交付 M0–M6 与 M8 核心平台能力，并演进[数据底座与黄金病例治理决策](2026-12-01-data-foundation-and-golden-case-governance.md)与[智能体原生应用平台决策](2026-12-03-agent-native-application-platform.md)中的后续边界（M7 远程 SSH/OCI GPU 算力与 M9 Electron 原生桌面端保留为[演进路线图](../../../ROADMAP.md)中的 `planned` 方向）：

### 1. 前端 6 主空间拓扑、后端 21 模块单体与三轴正交冻结

- **前端 `AppRail` 收敛为 6 大主空间 + 设置中心**：新增第 6 主空间 **`/data`（数据工作室 Data Studio，`Alt+6`）** 承载资产总览与目录（含 Policy 模式切换）、数据源接入、虚拟患者与合成数据槽位、临床数据导出、四引擎探索对比与画像/作业监控；升级 **`/research`（科研工作室 Research Studio，`Alt+4`）** 承载论文与 58 份指南统一检索库、专题追踪、`Evidence Record` / `LLM Wiki` 与科研课题/双层校验/复现包抽屉；暂不单开 `/sim` 一级主空间，由管理员 `/scenario-data`（`ScenarioDataWorkspace`）收编合成患者库、虚拟患者管理工作台（`VirtualPatientStudio`，与 `/data` 共享复用）与协作评测回归台（`ClinicalBenchmarkStudio`）；前端功能域扩展为 `shell/` + 14 个 `features/*`（新增 [`data-studio`](../../../../apps/web/src/features/data-studio/index.ts) 与 [`research`](../../../../apps/web/src/features/research/index.ts)）。
- **后端 17 → 21 个规范模块（保持 6 个 `packages/*` 不膨胀）**：在 L3 新增共享 [`analytics`](../../../../apps/server/src/modules/analytics/index.ts)（从 `applications` 抽离供 `/apps` 与 `/data` 共用）与 [`clinical-data`](../../../../apps/server/src/modules/clinical-data/index.ts)（双临床格式投影），在 L4 新增可选 [`compute`](../../../../apps/server/src/modules/compute/index.ts) 与可选 [`research`](../../../../apps/server/src/modules/research/index.ts)，全系统共 21 个服务端模块（其中 8 个已接入 `ModuleHost` 的可选模块：`drg-cn`、`voice`、`fhir-interop`、`lakehouse`、`agent-mirage`、`applications`、`compute`、`research`）。
- **两层存储分离与三轴正交冻结**：Data Catalog SQLite（`.data/clinmesh-catalog.sqlite`）通过迁移 `0002_data_policy_and_asset_nature` 与 `0003_data_sources_and_profiles` 登记不可变发布态治理资产（扩展 `clinmesh.asset.v1` 支持 `nature`、`usagePolicy`、`fieldDerivations` 与 `patient-record-snapshot`、`collaboration-trajectory`、`model-asset`、`research-bundle`）、工作区 Policy 配置与审计、5 模态数据源配置及 DuckDB 数据画像快照；跨 `Epoch` 可变工作态归各模块独占于 Operational SQLite 迁移 `0133`–`0138`（每表严格单主登记于 [`table-ownership.ts`](../../../../apps/server/src/kernel/table-ownership.ts)），实现 **`Epoch`**（HIS 临床运行与医院/参考包）、**`Asset Version`**（不可变数据与科研包）与 **`Run / Job`**（单次计算或评测）三轴正交冻结。

### 2. 数据真实性修复与务实 Policy Gateway（M0）

- 拆分 [`specialty-cohorts.ts`](../../../../apps/server/src/modules/analytics/infra/specialty-cohorts.ts) 为纯观测研究表（`open_pima_diabetes`、`open_uci_heart`、`open_uci_ckd`，显式标 `Data Nature = 'observed'`；`research` 模式拉取失败 fail-closed 报错，严禁静默回退合成数据）与显式演示合成表（`specialty_*_cohort`），并引入正交契约 [`data-policy.ts`](../../../../packages/contracts/src/data-policy.ts) 定义 `Data Nature`、`Field Derivation` 与 7 项 `Data Usage Policy`。
- 落地纯确定性 [`policy-evaluator.ts`](../../../../packages/data-foundation/src/policy-evaluator.ts) 与 [`agent-egress-policy.ts`](../../../../apps/server/src/modules/agent-runtime/application/agent-egress-policy.ts)：四项不可逆底线永久 fail-closed（`POLICY_CASE_TRUTH_FORBIDDEN`、`POLICY_RAW_PHI_FORBIDDEN`、`POLICY_PUBLIC_REMOTE_REDISTRIBUTION_BLOCKED`、`POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED`）；工作区级 `enforcementMode` 默认 **`advisory`**（告警与审计留痕，不阻断本机研发与自建算力），需要严格合规时可一键切换 **`strict`**，结合 LLM Provider `egressZone: 'self-hosted' | 'cloud'`（本地 `~/.claude`/`~/.codex` 显式标为 `cloud`）硬拦截受限资产云端外发。

### 3. 双临床投影格式、多源接入画像与三段式虚拟患者台（M1–M2）

- **双临床数据格式（L3 `clinical-data`，迁移 `0133_clinical-data-projections.sql`）**：按需生成跨 `Epoch` 不可变的 **`Patient Record Snapshot`**（`clinmesh.patient-record.v1`，预留 7 阶段纵向事件轴与 `occurredAt / recordedAt / availableAt` 三时间戳，附字段来源与脱敏报告）与 **`Collaboration Trajectory`**（`clinmesh.trajectory.v1`，按需归并 `Action Trace`、`pi-durable` 会话与用量指标、`Consultation Record`、审批记录及 `staged_draft_edit_diff` 人工改写字段 Diff，显式保留 `initiatorRef / executorRef / approverRef` 并永久剥离 CoT 与 `Case Truth`），配套 `/api/clinical-data/v1/*` 与 `clinmesh clinical records|traces` CLI。
- **5 模态数据源接入与 DuckDB Data Profiler**：`packages/data-foundation` 新增 [`source-connector.ts`](../../../../packages/data-foundation/src/source-connector.ts)（`local` / `http` / `s3` / `huggingface` / `physionet-local`）与基于 DuckDB 的 [`data-profiler.ts`](../../../../packages/data-foundation/src/data-profiler.ts)（缺失率、分位数与 IQR 异常值画像持久化），并在 `data/recipes/` 落地 MIMIC-IV Demo 2.2、PMC-Patients 子集与 NHANES 糖尿病/CKD 锁环境摄取配方。
- **三段式虚拟患者管理台（`case-simulation`，迁移 `0136_virtual-patient-cases.sql`）**：复用 [`golden-case-compiler.ts`](../../../../apps/server/src/modules/case-simulation/domain/golden-case-compiler.ts)、[`synthea-localized-identity.ts`](../../../../apps/server/src/modules/case-simulation/domain/synthea-localized-identity.ts) 与 [`synthetic-resident-id.ts`](../../../../apps/server/src/modules/case-simulation/domain/synthetic-resident-id.ts) 交付「真实开源临床骨架 + 中文本土化身份与 `990000` 合成身份证包装 + `Patient Persona` / 冻结 `Case Truth` / 可选素材绑定」三段式 `Virtual Patient Case`（显式标 `Data Nature = 'mixed' | 'simulated'`），在 `/data` 与 `/scenario-data` 统一呈现 `VirtualPatientStudio`（实时 `personaLeaksDiagnosis` 检验、一键物化投入当前 `Epoch` 与导出 `Case Pack` / `Patient Record Snapshot`，未预置检查保持 `INVESTIGATION_UNSUPPORTED`）。

### 4. 共享 L3 `analytics` 网关与四引擎实测对比（M3）

- 抽离 L3 `analytics` 模块（[`analytics-query-engine.ts`](../../../../apps/server/src/modules/analytics/infra/analytics-query-engine.ts)），通过统一受 Policy 守门的 `/api/analytics/v1/*` 提供三条窄查询通道：`POST /semantic/batch`（确定性 `Semantic Compiler`）、`POST /perspective/virtual`（[`perspective-view-compiler.ts`](../../../../apps/server/src/modules/analytics/domain/perspective-view-compiler.ts) 编译受控 SQL 并经 `@duckdb/node-api` 与 `apache-arrow` 输出 Arrow IPC 或列式块）与 `POST /mosaic/query`（单快照隔离只读 DuckDB 沙箱：`READ_ONLY`、`enable_external_access=false`、`allow_unsigned_extensions=false`、[`mosaic-sql-guard.ts`](../../../../apps/server/src/modules/analytics/domain/mosaic-sql-guard.ts) SELECT AST 白名单与查询超时）。
- 前端在 `/data` Explorer 以 `React.lazy` 独立拆包挂载 Chart.js 基线、Vega-Lite、Perspective 与 Mosaic 四套平级适配器及性能观测对比栏，同时在 `pi-durable` 注册 5 项 Data Studio 工具（`data_search`、`data_inspect`、`data_profile`、`virtual_patient_draft`、`explorer_generate_view`）。实测构建与 DuckDB Neo 基准（10k / 100k / 1M 行合成队列）证实：**临床主包加载 0 KiB Vega-Lite / Perspective / Mosaic 代码且全仓 0 KiB DuckDB-Wasm**；在 1M 行数据集上 Perspective Virtual Server Arrow IPC 端到端聚合耗时约 **210 ms**，Mosaic 单快照只读沙箱聚合耗时约 **179 ms**，验证单进程 DuckDB Neo 服务端计算足以支撑百万行级交互探索而无需引入浏览器 WASM 双引擎。

### 5. 科研情报台、本地 `Compute Runtime`、双层校验与不可变 `Research Bundle`（M4–M6）

- **科研与指南情报台及临床知识防火墙（L4 `research`，迁移 `0134_research-intelligence.sql`）**：`/research` 在同一检索界面融合外部免费官方学术源（PubMed / Europe PMC / OpenAlex / ClinicalTrials.gov / bioRxiv & medRxiv / arXiv，以及可选纯 HTTP Firecrawl Local 与按需 `uv` IBM Docling 解析任务）与本地 58 份离线医学指南全文库；全部 `Evidence Record`（PICO + 原文 `sourceLocator`）与 FTS5 `LLM Wiki` 及后续课题均强制携带 `exploratory-research-only` 临床知识防火墙（数据库 CHECK 约束与 AST 边界门禁确保零写入临床 `Knowledge Claim` / `Disease Pack`）。
- **本地统一计算运行时（L4 `compute`，迁移 `0135_compute-runtime.sql`）**：演化既有 [`recipe-runner.ts`](../../../../packages/data-foundation/src/recipe-runner.ts) 为持久化、可取消、带租约恢复的 `Compute Job`（`clinmesh.job.v1`），交付 `trusted-sql`、`local-uv`（支持 `uv run --locked --offline` 端到端运行 NHANES `.xpt` 与隔离双运行复现）与 `container-isolated` 三种 Provider 及 `local-trusted` / `container-isolated` 两档信任配置；计算子进程零直连 Operational SQLite，任务退出码与产物校验发布解耦，配套 `clinmesh compute` CLI。
- **科研课题、两层 `Independent Verifier` 与 `Research Bundle`（L4 `research`，迁移 `0137_research-projects.sql`）**：落地研究方案可行性核验（`StudyFeasibilityService`）、[`IndependentVerifierService`](../../../../apps/server/src/modules/research/application/independent-verifier-service.ts) 两层校验门禁——Layer 1 为 100% 纯程序确定性 8 项硬门禁（`JOIN_ROW_INFLATION`、`UNIT_AND_CODE_CONSISTENCY`、`AVAILABLE_AT_FUTURE_LEAK`、`PATIENT_SPLIT_LEAKAGE`、`NHANES_SURVEY_WEIGHT_REQUIRED`、`DATA_USAGE_POLICY_COMPLIANCE`、`OBSERVED_RESEARCH_DATA_NATURE`、`FIXED_SNAPSHOT_REPRODUCIBILITY_HASH`），Layer 2 为隔离只读方法学审稿且永不覆写 Layer 1 失败；通过校验后按 `packKind: 'research-bundle'`（`clinmesh.research-bundle.v1`）发布不可变科研复现包至 Zone 2 `BlobStore` 与 Data Catalog（支持只读转译为 `/apps` 看板草稿或 Open Artifact 载荷），并注册 9 项 Research Studio Agent 工具与 `clinmesh research` CLI。

### 6. 临床人机协作三组评测与受控 Skill 回归门禁（M8）

- 在 `case-simulation` 模块（迁移 `0138_benchmark-runs.sql`）落地无头三组对照评测（`doctor-only` / `doctor-plus-agent` / `agent-only`），基于冻结 `Case Pack` 与 `Virtual Patient Case` 桥接 `Collaboration Trajectory` 与 `Agent Output Scorer` 指标，并在 `/scenario-data` 的 `ClinicalBenchmarkStudio` 提供指标并排对比与受控 `Skill Regression Patch` 闭环门禁（正向路径白名单、Unicode/中文安全红线不可变校验、闭环回归考卷与强制管理员人工审批流），全程保持 `Case Truth` 与 `Reveal Policy` 单向硬隔离。

## Alternatives considered

- **复制传统企业 MLOps 栈（引入 Marimo Server、MLflow Server、Airflow、Spark、Ray、K8s 与独立向量/图数据库）**：重型常驻进程违背单进程轻量单体原则，且在 Agent 原生模式下临床医生无需手写 Notebook 代码；将重型依赖下沉到按需 `Compute Job` 与锁环境 `uv` 进程更轻量、可审计且易维护。
- **把草稿论文、课题实验与运行中 Job 全部塞入 `Data Catalog SQLite`**：会将 Catalog 变成跨模块上帝表并破坏单库表所有权；改为「已发布不可变资产登记 Catalog，跨 `Epoch` 可变工作态按模块独占 Operational SQLite」兼顾统一治理与清晰边界。
- **为 `llmEgress` 默认开启不可关闭的强硬拦截**：会一刀切锁死本机研发与自建算力；改为「四项不可逆红线永久 fail-closed + `llmEgress` 默认 `advisory` 审计留痕、按需切换 `strict`」兼顾研发效率与严格外部 DUA 合规。
- **直接将 AGPL-3.0 的 Firecrawl 源码或全栈 Docker 嵌入 ClinMesh**：引入重型运维与开源协议传染风险；改为免费官方学术 API 优先 + 纯 HTTP 可选对接本地单二进制 Firecrawl Local 零传染获得同等抓取能力。
- **建设复杂生理动力学疾病仿真器并单开第 7 个 `/sim` 一级主空间**：过度复杂且分散导航；改为三段式 `Virtual Patient Case` 收编入 `/data` 与管理员 `/scenario-data`，保持 `AppRail` 收敛于 6 主空间。
- **仅靠纸面论证提前淘汰可视化引擎，或将 Mosaic `RestConnector` 直连主 DuckDB**：纸面参数难以替代真实交互体验，直连主 DuckDB 又会打开任意 SQL 越权口；改为统一 L3 `analytics` 网关 + 单快照只读沙箱 + `React.lazy` 四引擎实测对比，用 1M 行基准实测数据指导演进。
- **为浏览器分析或远期桌面端引入 DuckDB-Wasm**：单进程 DuckDB Neo（`@duckdb/node-api`）实测百万行聚合已在 179–210 ms 级且零浏览器内存翻倍与主包膨胀，远期 Electron 桌面端同样可直接复用本地 Hono + SQLite + DuckDB Neo。

## Consequences

- ClinMesh 在单进程模块化单体（21 个后端模块 / 8 个可选模块、6 个共享包、14 个前端功能域、6 大主空间 + `/settings`）内完成「临床诊疗数据生产 + 数据治理分析与虚拟患者 + 临床科研实验验证与人机协作评测」全链路落地，Operational SQLite 新增迁移 `0133`–`0138`，Data Catalog SQLite 新增迁移 `0002`–`0003`，全量受 `verify:boundaries`、`table-ownership`、`lint:ui-consistency` 与自动化测试守门。
- 实测主包保留 **0 KiB** Vega-Lite / Perspective / Mosaic 与全仓 **0 KiB** DuckDB-Wasm；1M 行 DuckDB Neo 基准实现 Perspective Arrow IPC **210 ms** 与 Mosaic 单快照只读沙箱 **179 ms**。
- 强不变量持续生效：临床工作面维持零任意 SQL 与零 Python 依赖；`simulated` / `mixed` 资产永久不可混入 `observed-only` 科研与训练；探索性科研资产（`exploratory-research-only`）永久不可回流临床 `Knowledge Claim` 或 `Disease Pack`；`Case Truth` 永久与常规读取、导出、轨迹、智能体和评测主体隔离。
- **M7（`SshOciProvider` 远程 SSH/OCI GPU 算力扩展与受控远程训练）**与 **M9（`apps/desktop` Electron 本地 Hono + SQLite + DuckDB Neo 原生桌面端封装，零 DuckDB-Wasm）**当前未实施，保持在[演进路线图](../../../ROADMAP.md)中作为 `planned` 方向持续追踪。
