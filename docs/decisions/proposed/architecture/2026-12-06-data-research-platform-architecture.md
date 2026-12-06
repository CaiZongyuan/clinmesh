# Agent Note: Agent-native 医疗数据工作室、虚拟患者管理台与临床科研平台架构

Status: proposed

## Problem

ClinMesh 已在双层模块化单体（17 个后端模块 + 6 个共享包）、统一数据底座（`@clinmesh/data-foundation`、Data Catalog SQLite、可选 DuckLake 湖仓与离仓分发）与智能体原生临床应用平台（`/apps`、DuckDB 语义分析、OpenUI 与可选 `Open Artifact`）上积累了丰富底层原语，但在迈向完整的医疗数据治理、拟真患者演示与 Agent 原生临床科研闭环时，存在六项结构性缺口：

1. **真实观测数据与合成演示数据混写导致潜在标签泄漏**：[specialty-cohorts.ts](../../../../apps/server/src/modules/applications/infra/specialty-cohorts.ts) 将基于 `diabetes_outcome` 派生的合成 HbA1c、eGFR 与用药字段混入 NIDDK Pima 队列却标记为 `public-deidentified` / `open-dataset`，CKD 队列全量合成，心血管队列在下载失败时静默回退合成数据；在科研分析与模型训练场景下不可接受。
2. **数据用途策略缺少统一执行层与真实性正交元数据**：[数据底座与黄金病例治理决策](../../implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)一期有意暂缓了运行期 `llmEgressPolicy` 拦截，且现有 `clinmesh.asset.v1` 尚未拆分 `Data Nature`、`Field Derivation` 与 `Data Usage Policy`；同时需要避免过度严苛的默认硬拦截反过来制约本地研发与未来自建算力部署。
3. **缺少面向科研与评测的两类核心临床数据投影格式**：系统已拥有实时评分用的 `Clinical Fact Ledger` 与命令级 `Action Trace`，但尚未沉淀跨 `Epoch` 不可变的患者纵向只读投影包（`Patient Record Snapshot`）与涵盖人机改写纠偏信号（`Staged Draft` 人工修改 Diff）、审批因果和 `pi-durable` 上下文统计的轻量协作轨迹（`Collaboration Trajectory`）。
4. **虚拟患者构建与合成数据管理分散，缺乏直观统一界面**：现有仿真患者库、Persona 编辑、Case Truth 核对、影像/病理准备分散在不同管理员页签中，也尚未把真实开源病例（如 MIMIC-IV Demo / PMC-Patients）与仓内既有的中文本土化身份/地址/`990000` 合成身份证能力结合为优雅、非复杂的统一虚拟患者管理工作台。
5. **分析计算耦合在应用模块，探索可视化引擎尚未实测定型**：`AnalyticalQueryEngine` 与全局单串行 DuckDB 队列归属 L4 `applications` 模块，HIS 实时视图依赖全表内容哈希失效缓存；Vega-Lite、Perspective（Virtual Server）与 Mosaic 的真实性能、体验与 Agent 友好度需要在同一安全查询网关下通过真实数据对比后定型。
6. **科研情报、统一计算与科研成果闭环尚未打通**：现有 `/research` 空间仅为合成患者列表与 CSV 导出，缺少融合外部学术论文与既有 58 份离线医学指南的检索追踪界面、按需执行的统一持久化计算运行时（`uv`/Python 与可选 SSH/OCI 远程 GPU）、跨 `Epoch` 不可变科研成果包与独立验证门禁，且必须与临床 `Knowledge Claim` / `Disease Pack` 保持绝对隔离。

## Proposal

在坚持**优雅、轻量、高性能、Agent-native** 四原则及单进程 TypeScript 模块化单体（不拆微服务、不引入重型常驻中间件）的前提下，规划 ClinMesh 从“单点数据底座”演进为“医疗数据生产 + 数据治理分析 + 临床科研实验”三闭环平台，并部分演进[数据底座与黄金病例治理决策](../../implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)与[智能体原生应用平台决策](../../implemented/architecture/2026-12-03-agent-native-application-platform.md)中的后续边界：

### 1. 前端空间拓扑与后端模块化单体增量边界

- **前端 `AppRail` 收敛为 6 主空间 + 设置中心**：新增 **`/data`（数据工作室 Data Studio）** 承载 Catalog、Sources、虚拟患者与合成数据管理、临床数据导出、三引擎 Explorer 与质量/作业监控；升级 **`/research`（科研工作室 Research Studio）** 承载论文与指南统一检索追踪、`Evidence Record` / `LLM Wiki`、科研课题、实验与模型资产；**暂不单开 `/sim` 一级主空间**；`/settings` 收口为系统装配（模块开关、远端凭据、模型 Provider、`egressZone`、免费学术 API 配置与 Policy 模式）。
- **后端 17 → 21 模块（L0–L4 单向 DAG，保持 6 个 `packages/*` 不膨胀）**：扩展 `data-governance`（L1）、`case-simulation`（L3）、`lakehouse`（L4 可选）与 `agent-runtime`（L4）；新增 L3 共享 **`analytics`**（从 `applications` 抽离，供 `/apps` 与 `/data` 共同消费）、L3 **`clinical-data`**（双临床格式投影），以及 L4 可选 **`compute`**（统一计算作业）与 **`research`**（内聚文献、课题、实验与模型，暂不拆碎）。新增契约归 `packages/contracts`，通用治理与校验原语归 `packages/data-foundation`。
- **两层存储分离与三轴正交冻结**：`Data Catalog SQLite`（`.data/clinmesh-catalog.sqlite`）仅登记**已发布、不可变、跨模块复用的治理资产**（扩展 `clinmesh.asset.v1` 兼容新增 `nature`、`usagePolicy`、`fieldDerivations` 与 `patient-record-snapshot`、`collaboration-trajectory`、`model-asset`、`research-bundle`）；可变工作态（Topic/Paper/Evidence/Wiki/Project/Experiment、Compute Job、投影游标与改写 Diff）按一表一主归各模块独占于 Operational SQLite，并统一以 `workspace_id` 跨 `Epoch` 存续。**`Epoch`** 仅冻结 HIS 临床运行态与医院/参考包，**`Asset Version / Snapshot`** 冻结分析与科研数据版本，**`Run / Job`** 冻结单次计算过程，三者互不干扰。

### 2. 数据真实性修复与务实 Policy Gateway（Phase 0）

- 拆分 [specialty-cohorts.ts](../../../../apps/server/src/modules/applications/infra/specialty-cohorts.ts) 为纯观测表（真实 UCI CKD 400 例、UCI Cleveland Heart、剔除派生列的纯观测 NIDDK Pima，标 `Data Nature = 'observed'`）与显式演示合成表（`demo_specialty_*`，标 `simulated`）；科研/训练模式下载失败 fail-closed 报错，严禁静默回退合成数据。
- 引入正交术语 **`Data Nature`**（`observed | simulated | mixed | reference`）、字段级 **`Field Derivation`**（`observed | normalized | derived | imputed | annotated | synthetic`）与 **`Data Usage Policy`**（`read | analysis | llmEgress | remoteCompute | modelTraining | export | redistribution`），不与既有临床 `Provenance` 或 `Data Lineage` 混用。
- **务实 Policy Gateway（四项红线永硬执行 + 外发模式可切换）**：`Case Truth` 硬隔离、原始未脱敏 PHI 禁止入库、受限/不可再分发资产禁止推向公开远端、模拟数据禁止静默混入真实观测统计与训练集这四条底线永久 fail-closed；`llmEgress` 与 `remoteCompute` 在 Workspace 级默认为 **`advisory`**（标徽 + 审计留痕，不制约本机研发与自建算力），需要满足严格外部 DUA 时可一键切换 **`strict`**，按 Provider 的 `egressZone: 'self-hosted' | 'cloud'`（将 `~/.claude`/`~/.codex` 显式标为 `cloud`）硬拦截云外发。

### 3. 两类核心临床数据投影与优雅虚拟患者管理台

- **`Patient Record Snapshot`（`clinmesh.patient-record.v1`）**：跨 `Epoch` 不可变只读投影包（`timeline.parquet` + `fhir/*.ndjson` + `conversations.jsonl` + 媒体只读哈希引用 + `field-derivations.json`），预留 7 阶段纵向事件轴与 `occurredAt / recordedAt / availableAt` 三时间戳；v1 投影 HIS 已覆盖的门诊、住院、PCI、检验检查与出院事实，诊前 IoT 与术中波形先作可选外部导入槽，不建第二套可写病历库。
- **`Collaboration Trajectory`（`clinmesh.trajectory.v1`）**：保持极致轻量，不建重型实时点击流总线；90% 作为按需 Projector 归并既有 `Action Trace`、`pi-durable` 会话与 `model_usage_attempt`（Context Inspector）、`Consultation Record` 与审批记录，仅在 `ui-agent-bridge` / `CommandExecutor` 轻量补采 `Staged Draft` 医生人工改写的结构化字段级 Diff（`staged_draft_edit_diff`），显式记录 `initiatorRef / executorRef / approverRef` 且永久剥离模型私有 CoT 与未揭示 `Case Truth`。
- **优雅三段式虚拟患者引擎与统一管理台（`/data/virtual-patients`）**：不做复杂生理动力学仿真器；直接复用 [golden-case-compiler.ts](../../../../apps/server/src/modules/case-simulation/domain/golden-case-compiler.ts)、[synthea-localized-identity.ts](../../../../apps/server/src/modules/case-simulation/domain/synthea-localized-identity.ts) 与 [synthetic-resident-id.ts](../../../../apps/server/src/modules/case-simulation/domain/synthetic-resident-id.ts)，按「① 真实开源临床骨架（MIMIC-IV Demo / PMC-Patients / UCI / 既有 PCI 与心肾病例）+ ② 中文本土化姓名/省市地址/`990000` 身份证包装 + ③ `Patient Persona` / 冻结 `Case Truth` / 可选影像病理绑定」三段式组织 `Virtual Patient Case`，在 `/data` 收编既有分散仿真页为主从式管理工作台（支持表单直编、Data Agent 起草本土化与缺项补全、实时 `personaLeaksDiagnosis` 检验、一键投入 `Epoch` 或导出 `Case Pack`），在线运行维持未预置检查 `INVESTIGATION_UNSUPPORTED` 零模型编造。

### 4. 共享 `Analytics Gateway` 与 Vega-Lite / Perspective / Mosaic 三引擎实测对比

- 从 `applications` 抽离 L3 `analytics` 模块，拆分 DuckDB 交互只读连接池与批处理物化写队列，将 HIS 实时模型缓存失效改为单调 `revision / watermark`，并修复 `AppChartCanvas` 重复销毁重建开销。
- 提供统一受 Policy 守门的 `/api/analytics/v1/*` 三条窄通道：`POST /semantic/batch`（确定性 `Semantic Compiler`，服务 Chart.js / OpenUI / Vega-Lite）、`POST /perspective/virtual`（`ViewConfig` 服务端编译受控 SQL 并经 `@duckdb/node-api` 输出 Arrow IPC 或列式块）、`POST /mosaic/query`（针对单个已授权冻结 Parquet 快照建立隔离只读 DuckDB 沙箱：`READ_ONLY`、`enable_external_access=false`、`allow_unsigned_extensions=false`、单视图绑定、SELECT AST 白名单与 5 秒超时，彻底阻断原始 SQL 越权访问）。
- 前端在 `/data` Explorer 以 `React.lazy` 独立拆包挂载 4 套平级适配器（Chart.js 基线 / Vega-Lite / Perspective / Mosaic）与统一对比观测栏（冷启包体、P50/P95 延迟、内存、Agent 生成准确率），确保默认 HIS 主入口加载 **0 KiB** 新增引擎代码；实测对比优劣后可整目录淘汰未胜出适配器。

### 5. Research & Guideline Intelligence、统一 `Compute Runtime` 与 `Research Bundle`

- **论文 + 指南统一检索追踪与双知识层硬防火墙**：`/research` 在同一入口融合外部学术文献与既有 58 份离线医学指南全文库（`.data/clinmesh-guidelines.sqlite`）；内置免费可配置官方 API（PubMed E-utilities、Europe PMC / PMC 开放 JATS XML、OpenAlex、ClinicalTrials.gov、bioRxiv/medRxiv/arXiv 与本机 Zotero Local API）；通过纯 HTTP Adapter 可选对接单二进制 **Firecrawl Local**（`http://127.0.0.1:3002`，仅以 MIT HTTP 协议调用，零 AGPL 源码入仓）并通过按需 `uv` Job 可选对接 **IBM Docling（MIT）** 解析复杂 PDF 表格；提取的 `Evidence Record`（PICO + 原文定位 + 撤稿/版本状态）与 SQLite FTS5 `LLM Wiki` 归属探索性科研知识层，与临床 `Knowledge Claim` / `Disease Pack` / `Offline Knowledge Pipeline` 保持物理与权限硬防火墙。
- **双信任域执行边界与统一 `Compute Job`（`clinmesh.job.v1`）**：临床工作域（HIS / `Clinician Assistant` / `/apps`）永久维持零任意 SQL 与零 Python 依赖；L4 可选 `compute` 模块将既有 [recipe-runner.ts](../../../../packages/data-foundation/src/recipe-runner.ts) 演进为持久化、可取消、可重启恢复的 `Compute Job` 与 `ComputeProvider`（`TrustedSqlProvider`、`LocalUvProcessProvider`、`ContainerIsolatedProvider`、`SshOciProvider`），支持默认 `local-trusted` 与可选 `container-isolated` 两档信任配置；计算进程绝不直连 Operational SQLite，任务退出码与产物验证发布解耦；明确不引入 Marimo Server、MLflow Server、Airflow、Spark、Ray 与 Kubernetes。
- **`Research Bundle` 与两层 `Independent Verifier`**：科研产物（`study.json`、`dataset.lock.json`、`analysis.py`、`pyproject.toml`、`uv.lock`、`outputs/`、`verification.json`）作为跨 `Epoch` 不可变资产（`packKind: 'research-bundle'`）存 Zone 2 Blob Store 并登记 Data Catalog，前台原生用 OpenUI / Chart.js 交互审阅（可选推送至 `Open Artifact`）；`Independent Verifier` 分 Layer 1 确定性纯程序硬门禁（Join 膨胀、单位编码、`availableAt` 未来泄漏、患者级划分交叉、NHANES 抽样权重、快照复现）与 Layer 2 隔离只读 LLM 审稿。
- **Electron 原生桌面端兼容基线（M9+）**：远期复用同一本地 Hono + SQLite + DuckDB Neo 进程打包，不引入 DuckDB-Wasm；当前只守住单一 `CLINMESH_DATA_DIR`、前后端零直触文件系统与原生扩展收敛边界。

### 6. 本地分阶段实施路线（`v0.1` → `v0.2` → `v0.3`）

- **`v0.1`（P0 核心主干：M0–M3）**：`M0` 数据真实性修复与务实 Policy Gateway → `M1` `clinical-data` 模块、`Patient Record Snapshot v1` 与极简 `Collaboration Trajectory v1` 投影 → `M2` 真实公开数据摄取（UCI CKD/Heart/纯观测 Pima、MIMIC-IV Demo 2.2、PMC-Patients 子集 + `controlled-deidentified` 负向夹具）与三段式虚拟患者管理台 → `M3` `/data` Data Studio、L3 `analytics` 网关与 Vega-Lite / Perspective / Mosaic 三引擎实测对比。
- **`v0.2`（P1 科研与计算闭环：M4–M6）**：`M4` `research` 模块一期（论文 + 58 份指南统一检索追踪、免费官方 API + 可选 Firecrawl Local / Docling 插件与知识防火墙）→ `M5` `compute` 模块统一 `Compute Job`（`uv`/Python + NHANES `.xpt` 端到端）→ `M6` `Research Studio`、`Research Bundle` 与两层 `Independent Verifier`。
- **`v0.3`（P2 训练、评测与桌面端：M7–M9）**：`M7` `SshOciProvider` 远程 GPU 训练、`Model Asset` 注册与受控自动实验 → `M8` 临床人机协作对照 Benchmark 与 Skill 回归进化 → `M9` `apps/desktop` Electron 本地 Hono + DuckDB Neo 原生打包验证。

## Alternatives considered

- **直接复制 Databricks / 传统企业 MLOps 架构（引入 Marimo Server、MLflow Server、Airflow、Spark、Ray、K8s 与独立向量/图数据库）**：重型常驻进程彻底违背单进程轻量单体原则，且在 Agent 时代医生无需手写 Notebook 代码，将重型依赖下沉到按需 `Compute Job` 生命周期更轻量、易维护。
- **把所有草稿论文、实验与运行中 Job 全部塞进 `Data Catalog SQLite`**：会把 Catalog 变成跨模块上帝表并破坏一表一主隔离；改为「发布态不可变资产进 Catalog、工作态实体分模块独占」可兼顾统一治理与模块化边界。
- **为 `llmEgress` 默认开启不可关闭的强硬拦截，把本机研发与云端 CLI 一刀切锁死**：短期过度自我设限且后续将自建本地算力；改为「四项不可逆底线永硬拦截 + `llmEgress` 默认 `advisory`、按需切 `strict`」兼顾效率与强合规。
- **直接将 AGPL-3.0 的 Firecrawl 源码或全栈 Docker（Redis + RabbitMQ + Postgres + Playwright）嵌入 ClinMesh**：引入重型运维与开源协议传染风险；改为官方免费学术 API 优先 + 纯 HTTP 可选对接单二进制 `Firecrawl Local` 零传染获得同等能力。
- **建设完整生理动力学疾病仿真引擎并单开第 7 个 `/sim` 一级主空间**：过度复杂且分散导航；改为基于真实临床骨架 + 既有中文本土化能力 + `Patient Persona` 的三段式优雅模型并收编入 `/data` 管理工作台。
- **仅靠纸面论证提前二选一淘汰 Vega-Lite / Perspective / Mosaic，或直接将 Mosaic `RestConnector` 暴露给主 DuckDB**：纸面参数难替代真实交互与 Agent 生成体验，直连主 DuckDB 又会打开任意 SQL 越权口；改为统一 `Analytics Gateway` + 单快照只读沙箱 + `React.lazy` 三引擎实测对比后再定型。
- **为 Electron 桌面端引入 DuckDB-Wasm**：Electron 已可直跑本地 Hono 与原生 `@duckdb/node-api`（C++ 机器码、原生内存与文件系统），无必要承担浏览器 WASM 内存与双引擎同步成本。

## Acceptance criteria

- **M0（Phase 0）**：纯观测 Pima 不含任何 `outcome` 派生列，UCI CKD 真实解析 400 例，科研模式下载失败 fail-closed；`strict` 模式负向测试阻断 `controlled-deidentified` 夹具发往云端 LLM 与 `~/.claude`/`~/.codex`，默认 `advisory` 模式记录审计且不阻断开发。
- **M1（双临床数据格式）**：真实门诊/住院协作流程可按需导出 `clinmesh.patient-record.v1` 与 `clinmesh.trajectory.v1`，完整关联 `proposal -> draft-edit -> approval -> command` 因果链；重复导出规范化哈希一致，零 `Case Truth` / CoT / 凭据泄漏，且跨 `Epoch` 重置不丢失已发布导出包。
- **M2（真实数据与虚拟患者台）**：MIMIC-IV Demo 2.2 与 PMC-Patients 子集经统一配方入库；`/data/virtual-patients` 支持可视化编辑真实骨架、中文本土化身份、Persona（实时防泄漏检查）与折叠 Case Truth 并一键投放当前 `Epoch`，在线未预置检查保持 `INVESTIGATION_UNSUPPORTED`。
- **M3（Data Studio 与三引擎对比）**：`/data` 上线且默认 `/clinical` 主包加载 **0 KiB** Vega-Lite / Perspective / Mosaic 代码；`/api/analytics/v1/mosaic/query` 负向测试阻断全部非只读语句与跨快照读取；完成 10k / 100k / 1M 行与 30 题 Agent 生成对比实测并形成去留结论。
- **M4–M6（科研与统一计算闭环）**：`/research` 融合外部免费官方 API（及可选 Firecrawl Local / Docling）与 58 份离线指南且 AST 边界验证零写入临床知识管线；`compute` 模块支持 `uv run --locked` 跑通 NHANES `.xpt` 摄取、取消与重启恢复；Layer 1 `Independent Verifier` 可稳定拦截错误 Join、漏抽样权重与数据泄漏，`Research Bundle` 可离线独立复现。
- **M7–M9（训练、评测与桌面端）**：`SshOciProvider` 完成断线可恢复训练与 `Model Asset` 回收且 Experiment Agent 无法触碰测试集；三组人机对照 Benchmark 在冻结病例上可复现；Electron 原生加载 `better-sqlite3` 与 `@duckdb/node-api` 且全仓零 DuckDB-Wasm 依赖；全量通过 `pnpm verify:boundaries`、`pnpm check` 与真实 Playwright E2E。

## Risks

- **`@duckdb/node-api` Arrow IPC 传输性能瓶颈**：Node Neo 尚无旧版 `arrowIPCStream()` 直出接口，需在 M3 实测验证 DuckDB `arrow` 扩展 `to_arrow_ipc()` 与 `fetchAllChunks()` 转 `apache-arrow` 在 100 万行数据集上的真实延迟与内存占用。
- **Mosaic 浏览器侧 SQL 沙箱逃逸面**：Mosaic 默认发送 SQL 字符串，必须通过只读单快照 DuckDB 连接、`enable_external_access=false`、`allow_unsigned_extensions=false`、AST 严格白名单与查询超时多层纵深防御，并在 M3 补齐专门安全单测。
- **混合虚拟患者误入真实科研统计**：真实开源骨架叠加中文本土化与 Persona 后极易被误当作真实观测记录；必须以 `Data Nature = 'simulated' | 'mixed'` 硬门禁阻断其进入 `observed-only` 统计与模型训练任务。
- **科研探索知识向临床决策意外回流**：`Evidence Record` 与 `LLM Wiki` 迭代速度快但未经临床签署，必须靠模块边界与零写端口保证其无法影响 `Disease Pack`、`Clinical Score` 或 `Clinical Quality Alert`。
- **并发实施范围蔓延**：三闭环总跨度涵盖 M0–M9；严格按 `v0.1`（M0–M3）→ `v0.2`（M4–M6）→ `v0.3`（M7–M9）分阶段建票验收，未完成前序里程碑硬门禁前不提前扩张后序模块。
