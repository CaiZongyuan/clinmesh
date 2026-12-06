# 系统范围与拓扑

本文拥有系统定位、模块与数据职责、单实例部署拓扑、当前实现范围及跨领域架构保证。系统总入口见[系统架构](../ARCHITECTURE.md)，医院业务全景见[医院业务全景](../BUSINESS.md)，统一业务语言见[词汇表索引](../../GLOSSARY-MAP.md)，数据与素材边界见[数据架构与素材边界](../DATA.md)，业务验证要求见[测试策略](../TESTING.md)。

<a id="0-执行摘要"></a>

## 执行摘要

ClinMesh 不是生产医院信息平台，也不是完整 FHIR Server 产品。它用可重复、可审计的医院仿真场景，让人类岗位在单实例多空间 Web 工作台（`apps/web`：`shell/` + 14 个 `features/*`，`AppRail` 六大主空间含 `/apps` 临床应用平台、第 6 空间 `/data` 数据工作室与升级后的 `/research` 科研工作室）、内置 `pi-durable` 临床助手经 `@ui-sdk/react` 原位协作与审批门禁、可选 `@clinmesh/agent-mirage` 只读 VFS 探索与虚拟 CLI、以及任务 Agent 经 `clinmesh` CLI 完成同一套中国公立医院业务交接与科研分析闭环。当前发布覆盖双层模块化单体边界（6 个共享包 + 服务端薄 `kernel/` 与 L1–L4 共 21 个规范模块，含 8 个可选模块）、多岗位普通门诊闭环、住院全链路（登记入科、床位、医嘱与给药、按采血管合管送检、手术与同台造影转 PCI、台内基数用药与耗材核实、出区结算清床与召回、病案首页归档、CHS-DRG 分组推演与医保办模拟核定）、统一数据底座与务实 Policy Gateway（`Data Catalog SQLite`、5 模态数据源接入与 DuckDB Data Profiler、声明式医院配置包与 `Epoch` 版本冻结、可选 `DuckLake` 湖仓与 `clinmesh.pack.v1` 离仓分发）、L3 共享 `analytics` 四引擎探索网关与 `clinical-data` 双临床投影（`Patient Record Snapshot` / `Collaboration Trajectory`）、三段式虚拟患者管理台与三组临床协作评测及 Skill 回归门禁、智能体原生临床应用平台（L4 可选 `applications`）、科研与指南情报台及双层 `Independent Verifier` / 不可变 `Research Bundle`（L4 可选 `research`）、本地统一计算作业运行时（L4 可选 `compute`）、内置 `pi-durable` 临床助手、阿里云百炼语音交互、Agent CLI、门诊业务本体切片及 Rspress 交互式文档门户。

```text
React 19 SPA (apps/web: shell/ + 14 features/* · @ui-sdk/react · AppRail 6 主空间 · /data · /research · /apps · 临床助手 · 语音 · 设置)
   |
   +-- /fhir/R5/* --------------- FHIR R5 只读互操作 API（可选模块 fhir-interop）
   +-- /api/his/v1/* ------------ 显式业务 Query / Command API
   +-- /api/sim/v1/* ------------ 场景、时钟、黄金病例包、三段式虚拟患者、协作三组评测与管理员重置 API
   +-- /api/data/v1/* ----------- 资产目录、Policy Gateway、5 模态数据源、Data Profiler、Pack、远端分发与可选 DuckLake API
   +-- /api/analytics/v1/* ------ 共享 L3 语义分析、Perspective Arrow IPC 与单快照只读 Mosaic 沙箱 API
   +-- /api/clinical-data/v1/* -- Patient Record Snapshot、Collaboration Trajectory 导出与改写 Diff API
   +-- /api/apps/v1/* ----------- 自定义临床应用、TSX 编译与 app-package API（可选模块 applications）
   +-- /api/compute/v1/* -------- 本地统一 Compute Job 运行时与日志/发布 API（可选模块 compute）
   +-- /api/research/v1/* ------- 论文/指南统一检索、Evidence Record、LLM Wiki、课题双层验证与 Research Bundle API（可选模块 research）
   +-- /api/assembly/v1/* ------- Runtime Assembly Profile、模块开关与受管安全重启 API
   +-- /api/auth/* -------------- Web 会话与十岗位上下文
   +-- /api/agents/* ------------ pi-durable 双智能体会话、SSE、能力清单、审批与 UI 桥接 API
   +-- /api/agent/mirage/v1/* --- 可选 Mirage 只读 VFS 探索与虚拟 CLI API（可选模块 agent-mirage）
   +-- /api/voice/* ------------- 阿里云百炼 Paraformer 实时 STT (WS) 与 Sambert TTS API（可选模块 voice）
   +-- /api/agent/v1/* ---------- Agent Client 与 Capability Grant 管理 API（供 CLI 使用）
            |
            v
     ModuleHost (21 个 L1–L4 模块，显式 PortRegistry / DomainEventBus) -> 薄 kernel (CommandExecutor / UnitOfWork)
                                                                                 |
                      +-----------------------------------+----------------------+-------------------+
                      v                                   v                      v                   v
             FHIR Resource Store                 HIS / 跨 Epoch 领域表      persistent outbox    Data Catalog SQLite
                      +------- Operational SQLite (single writer) -------+                      可选 DuckLake / BlobStore

     只读参考与素材边界：Reference SQLite（ICD-10/药品/检验） · Guideline SQLite（58 份指南） · 本地影像与病理素材目录
```

核心架构决策如下：

1. **FHIR 版本固定为 R5 `5.0.0`。** 项目 canonical base 固定为 `https://caizongyuan.github.io/clinmesh/fhir`；借鉴 Medplum 等开源实现时保持自有精简 R5 边界，不混入 R4 服务端模型。
2. **标准接口和业务命令分层。** FHIR API 用于标准资源读取、版本历史和白名单搜索；所有业务写入由 `/api/his/v1`、`/api/sim/v1` 或受控 `/api/agent/v1` 的显式 Command 完成，禁止客户端用通用 CRUD 编排挂号、医嘱、发药或收退款。
3. **按资源确定唯一权威数据源。** 标准临床和主数据以 FHIR JSON 为权威；库存、医保、收退款、住院聚合、仿真运行等领域以规范化关系表为权威并生成只读 FHIR 投影，禁止双向修改。
4. **严格声明真实能力。** 只实现资源能力注册表列出的交互和 SearchParameter canonical，不支持的参数返回 `400 OperationOutcome`。
5. **单 Node.js 进程与本地四类存储隔离。** Hono 在单进程内服务 API、SSE/WebSocket 与 Web 静态产物；`Operational SQLite` 独占可变 HIS 业务事实，`Data Catalog SQLite` 统一管理资产目录与契约，可选 `DuckLake` Parquet 湖仓（`@duckdb/node-api`）与 `BlobStorePort`（本地 `.data/blobs/` 或 S3/R2 兼容对象存储）按需承载分析宽表与离仓大对象，独立只读 Reference SQLite 与 Guideline SQLite 提供参考目录与指南检索。多端原生壳、远程主业务数据库和多实例并发写入均不在当前实现范围（远期规划见[演进路线图](../ROADMAP.md)）。
6. **仿真、来源中性病例与无头协作评测是一等领域。** 每个 `Case Run` / `Scenario Run` 绑定 `Workspace`/`Epoch`（冻结当期医院配置包与参考库版本）、虚拟时钟、来源中性 `Case Source -> Golden Case / Case Pack`（及三段式 `Virtual Patient Case`）、私有 `Case Truth`、`Patient Persona`、冻结的 `Investigation Result Snapshot` 和 `Action Trace`；`case-simulation` 已提供基于冻结病例的三组无头临床协作评测与受控 Skill 回归门禁，详见[仿真、病例与素材](simulation.md)。
7. **一个 Encounter 贯穿单次门诊，住院多维状态分立。** 门诊结构化病历签署前置为现代门诊开单门禁并独立于 Encounter 完诊，药品支付与发药在完诊后推进 Scenario Run；住院的行政在院、财务结算、清床与病案归档彼此独立。
8. **内置智能体与 CLI 共用同一业务内核。** 内置 `Clinician Assistant` 运行在服务端 `pi-durable` 运行时中，通过 `hisOperationCatalog`、`GET /api/agents/capabilities` 黑名单默认放行策略、QuickJS `codemode` 与 `@ui-sdk/react` UI 桥接协同工作，高风险正式提交挂起等待人类一键确认；`clinmesh` CLI 从同一 Operation Catalog 生成命令树并受短期单岗位 `Agent Capability Grant` 约束。

<a id="1-背景与目标"></a>

## 背景与目标

### 产品定位

当前消费者包括通过多空间 Web 工作台操作十个合成医院岗位（挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办、管理员）的人类用户、嵌入工作台的内置 `Clinician Assistant`、以及通过 `clinmesh` CLI 持单岗位短期授权执行的任务 Agent；LIS、放射与病理系统执行者作为受控系统 Actor 参与同一 Scenario Run。内置助手可读取可见临床事实、导航、起草与预填表单，高风险正式临床与财务提交必须由登录人类确认；任务 Agent 仅执行 Grant allowlist 允许的显式操作与只读 FHIR 查询。

### 必须满足

- 覆盖普通门诊与住院核心诊疗、检查检验、处方医嘱、药房调剂、收退款、合成医保待遇、病案归档及 CHS-DRG 分组核定语义。
- 对外提供版本明确、能力可发现、错误可解析的只读 FHIR R5 JSON API，以及带受信 Actor context、状态机校验、幂等、expected version、历史版本和审计的共享业务 Command。
- 为内置 `Clinician Assistant` 提供持久化 `pi-durable` 会话、黑名单默认放行与高危审批门禁、UI 桥接与 Context Inspector；为外部任务 Agent 提供可发现、schema 驱动、可恢复且按单岗位授权的 HIS CLI。
- 在单个 Node.js 进程中使用 file-backed SQLite，支持有序迁移、受控备份恢复、持久 outbox、隔离运行、Epoch 重置与确定性重放。
- 所有运行期数据严格遵守[两区数据合规红线](../DATA.md)，不连接真实医保、支付、短信、邮件、LIS、PACS 或电子票据平台；Zone 2 允许导入授权开源数据集与已完成去标识化的真实病例（强校验 `Data Classification` 与 `De-identification Attestation`），公开授权且已去标识的放射与病理素材不进入 Git、SQLite、日志或模型输入。

<a id="14-明确不做"></a>

### 明确不做

- 生产级 HIS、真实诊疗、真实费用结算或未脱敏原始 PHI 存储。
- 原生 Electron 桌面端、Expo / React Native 移动端、离线写入或多端界面复制（远期评估方向见[演进路线图](../ROADMAP.md)）。
- 外部宿主插件集成（DSH / AG-UI Gateway）、MCP 服务端、OAuth/SMART Agent 凭证及远程 SSH/OCI GPU 训练集群（当前内置 `pi-durable` 临床助手、可选 `@clinmesh/agent-mirage` 只读 VFS、本地三组无头协作评测、本地 `compute` 运行时与私有 Capability Grant CLI 为已实现边界；远程 GPU 与跨语言协议投影见[演进路线图](../ROADMAP.md)）。
- Cloudflare Worker、D1、Queues、PostgreSQL、Supabase、远程主业务数据库 adapter、跨库事务或多实例并发写入（S3/R2 兼容对象存储仅用于离仓 `BlobStorePort` 与 `clinmesh.pack.v1` 便携包分发）。
- 全国各省真实医保平台接口协议；完整 LIS、RIS/PACS、DICOM 归档、DICOMweb、手术麻醉、输血、院感、ICU、消毒供应或财务 ERP（胸片、胸部 CT 平扫阅片闭环与乳腺切片病理会诊为已实现窄范围，见[检验、检查与报告](examinations-and-reports.md)与[影像素材与病例影像准备](simulation.md#107-影像素材与病例影像准备)）。
- 完整 FHIR R5 资源全集、完整 Search、通用 FHIR 写入、自定义 FHIR Operation、Bulk Data 或正式合规认证。
- 临床图片、PDF、扫描件或其他 Binary 附件存储；签署文书仅保存受验证的结构化 FHIR JSON（影像与病理像素不属于附件，见[文书与附件边界](storage.md#98-文书与附件边界)）。

## 总体架构决策

<a id="31-模块化单体"></a>

### 模块化单体

系统采用双层单进程模块化单体（6 个共享 `packages/*` DAG + 后端薄 `apps/server/src/kernel/` 与 L1–L4 共 21 个规范模块），不拆微服务；模块间仅经公开 `index.ts`、`ports.ts` 显式同步 Port 或类型化 `DomainEventBus` / Outbox 交互，Operational SQLite 实行 100% 一表一主所有权，由 TypeScript AST 静态依赖与 SQL 扫描门禁（`pnpm verify:boundaries`）强制守卫，详见[模块化单体与双轨包加载决策](../decisions/implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)与[数据工作室、虚拟患者与科研平台决策](../decisions/implemented/architecture/2026-12-06-data-research-platform-architecture.md)：

```text
L4 智能交互、科研计算与可选适配层：agent-runtime · optional(voice / fhir-interop / lakehouse / agent-mirage / applications / compute / research)
L3 仿真、共享分析与临床数据投影层：case-simulation · analytics · clinical-data
L2 临床核心层：                  cds · diagnostics · pharmacy · billing · optional(drg-cn) · outpatient · inpatient
L1 基础与配置层：                identity · hospital-catalog · data-governance
L0 薄技术内核 (kernel/)：        UnitOfWork · CommandExecutor · FhirRepository · DomainEventBus · Outbox · table-ownership · ModuleHost
```

`ModuleHost` 启动时按 `.data/runtime-assembly.json` 对模块依赖图做拓扑排序校验；`core`/`domain` 模块在设置页与服务端均锁定为 ON，8 个已接入 `ModuleHost` 的 `optional` 模块（`drg-cn`、`voice`、`fhir-interop`、`lakehouse`、`agent-mirage`、`applications`、`compute`、`research`）支持切换并按静态显式白名单懒加载（禁用时对应路由统一返回 `503 MODULE_DISABLED`）。修改模块开关后在受管运行器下经 `exit code 75` 安全重启并由 Windows Job Object 仅重启服务端；若新启用可选模块装配失败，自动回滚至 `last-known-good` 快照降级启动。

<a id="32-多种-adapter一个业务内核"></a>

### 多种 adapter、一个业务内核

| 接口 | 消费者 | 用途 | 是否作为业务权威入口 |
| --- | --- | --- | --- |
| FHIR R5 REST（可选 `fhir-interop`） | 标准客户端、集成测试 | 标准资源读取、查询和历史 | 只读互操作面，不是业务写入口 |
| HIS / Sim Command API | Web 工作台、内部编排 | 医院业务聚合查询与受控状态变迁 | 是 |
| 数据治理与装配 API（`/api/data/v1/*` · `/api/assembly/v1/*`） | `/data` 数据工作室、设置页、`clinmesh data` CLI | Data Catalog、Policy Gateway、5 模态 Sources、DuckDB Profiler、Pack 生命周期、远端分发、可选 DuckLake 与模块装配 | 治理控制面；不旁路临床状态机 |
| 共享分析与临床投影 API（`/api/analytics/v1/*` · `/api/clinical-data/v1/*`） | `/data` Explorer、`/apps`、Data Studio 工具、`clinmesh clinical` CLI | 语义批量查询、Perspective Arrow IPC、单快照只读 Mosaic 沙箱与 `Patient Record Snapshot` / `Collaboration Trajectory` 导出 | 只读分析与跨 Epoch 投影面；不修改 HIS 事实 |
| 科研工作室与本地计算 API（`/api/research/v1/*` · `/api/compute/v1/*`，可选） | `/research` 科研工作室、`/data` 作业监控、Research Studio 工具、`clinmesh research` / `compute` CLI | 学术论文与 58 份指南联合检索、`Evidence Record` / `LLM Wiki`、课题双层校验、`Research Bundle` 与本地 `Compute Job` | 探索性科研与按需计算域（`exploratory-research-only`）；零写入临床知识管线 |
| 内置 Agent Sessions API（`/api/agents/*`） | Web 内置临床助手、全屏聊天与个人智能体空间 | `pi-durable` 持久会话、SSE 推送、黑名单默认放行工具投影、领域工具（App Builder / Data Studio / Research Studio）、UI 桥接与高危审批 | adapter；正式写入仍调用 HIS Command |
| 可选 Mirage 探索 API（`/api/agent/mirage/v1/*`） | 可选 `@clinmesh/agent-mirage` 探索会话 | 6 个只读 VFS 挂载（硬隐藏 `Case Truth`）与虚拟 `clinmesh` CLI | adapter；POSIX 写禁止，业务写入路由回 `OperationClient` / `CommandExecutor` |
| 语音服务 API（`/api/voice/*`，可选 `voice`） | 门诊问诊与助手输入框 | 阿里云百炼 Paraformer 实时 STT（WebSocket）与 Sambert TTS | 交互适配层；转写文本仅入草稿，不直接写病历 |
| `clinmesh` CLI + Agent Grant API | 人类运维、任务 Agent、合约测试 | Catalog 发现、HIS Query/Command、只读 FHIR、`data` / `clinical` / `compute` / `research` 命令组与 receipt 恢复 | adapter；复用现有 HTTP 与 Command owner |

Web 工作台、内置临床助手和 `clinmesh` CLI 最终调用相同的 Query 与 Command handler。未来扩展无状态 MCP 或跨语言操作面时，同样只投影同一业务契约，不在路由层复制状态机或直接写库。

<a id="33-权威数据所有权"></a>

### 权威数据所有权

系统按四个互不混写的边界管理数据：不可变来源档案（`Case Source` 与 `Synthetic Patient Profile Revision`）拥有独立只读外部病历命名空间；`Index Encounter` 及其关联资源构成私有 `Case Truth`；本院诊疗运行事实保存在 `Operational SQLite` 的 FHIR R5 与单主所有权领域表；统一资产契约与血缘归 `Data Catalog SQLite`，可选分析宽表归 `Clinical Lakehouse`（DuckLake Parquet），大对象归 `BlobStorePort`，全国疾病、药品、检验目录与指南全文分别保存在只读 Reference SQLite 与 Guideline SQLite。外部来源记录永不伪装成本院签署/执行记录，参考目录行也不复制进 operational SQLite，汇总见[数据架构与素材边界](../DATA.md)。

每类对外 FHIR R5 资源在能力注册表中声明唯一所有权：

| 所有权 | 资源/聚合 | 写入方式 |
| --- | --- | --- |
| `fhir-native` | Patient、AllergyIntolerance、Organization、Location、Practitioner、PractitionerRole、Encounter、Task、Account、ChargeItem、Observation、ServiceRequest、Specimen、DiagnosticReport、Condition、Medication、MedicationRequest、MedicationDispense、MedicationAdministration | 只由 Case 物化或业务 Command 创建和更新；FHIR API 只读 |
| `fhir-native-immutable` | 已签署的 Composition、document Bundle、Provenance | 业务 Command 只创建新资源；更正创建显式修订关系，不覆盖已签实例 |
| `domain-native` | Workspace Actor、Agent Client/Grant、`pi-durable` 会话与临床记忆、Synthetic Patient Profile/Case/Persona、Investigation Result Snapshot、Consultation、Registration、[住院事实](inpatient-workflows.md)、Diagnosis Draft/Confirmation、Prescription、收退款与医保待遇账、库存账、临床草稿、模型执行与用量账本、Scenario Run、Action Trace、audit_log | 只通过 `/api/agents/*`、`/api/agent/v1`、`/api/his/v1`、`/api/sim/v1` 或内部 Command 写入 |
| `domain-projection` | AuditEvent、InventoryItem、ImagingStudy、Procedure | 从领域事实同事务生成；FHIR API 只读 |
| `simulation-private` | Index Encounter、Case Truth、隐藏来源资源和生成模型输入 | 仿真解析器内部可读；管理员仅在受控核对边界只读 Case Truth，生成模型输入不公开；普通 HIS、FHIR、来源历史和所有岗位智能体不可读取 |

Account、ChargeItem、Invoice 表达标准账务交换事实并保存在 FHIR Resource Store；实际收款、退款、患者医保待遇分配和医院侧 DRG 核定保存在领域表，通过显式引用关联。

<a id="4-单实例约束"></a>

### 部署拓扑与单实例约束

运行期硬依赖为一个 Node.js Hono 进程与本地文件系统上的 SQLite 文件。开发环境可由 Vite（`51888`）独立提供前端热更新并反代 HTTP/SSE/WebSocket 至回环 Hono（`51868`）；生产构建由同一 Node.js 进程同时托管 Web 静态资源、SPA fallback、业务 API、智能体 SSE、语音 WebSocket 与 FHIR API。

operational SQLite 启用 `foreign_keys = ON`、`journal_mode = WAL` 和 `busy_timeout = 5000`，必须位于具备完整本地文件锁语义的本地磁盘。不支持多副本共享同一 SQLite 卷、多进程同时作为业务库 writer，或挂载在缺少锁保证的网络文件系统上。同进程 outbox dispatcher 的待处理状态全部持久化在 SQLite 中，进程重启通过租约过期与状态扫描恢复，不依赖内存定时器存活。数据库迁移、备份与带发行权威高水位合并的恢复合同见[数据库运维](storage.md#database-operations)。

### 深模块与代码结构

```text
.
├── apps/
│   ├── web/                 # Vite + React 19 多空间工作台：共享 shell/ + 14 个按域对齐的 features/*
│   ├── server/              # Hono 模块化单体：薄 src/kernel/ + L1–L4 共 21 个 src/modules/* + drizzle/ + config/drg/
│   ├── cli/                 # Catalog 驱动的 HIS/FHIR/data/clinical/compute/research CLI、凭据 adapter 与 skills/ 九个 clinmesh-* 运行时 Skills
│   └── docs/                # Rspress 交互式文档门户、公开投影白名单（public-manifest.ts）与 scripts/ 投影校验脚本
├── packages/
│   ├── contracts/           # Zod schema、DTO、Operation Catalog、数据治理契约、Agent 能力清单、语音与 FHIR 类型
│   ├── core/                # 无平台依赖的领域纯函数、临床评分、组套预筛与客户端规则
│   ├── ui/                  # 基于 @ui-sdk/react 与 Tailwind CSS 4 的视觉原语与外观主题引擎
│   ├── ontology/            # 自包含业务本体解析、跨模型校验与图谱查询内核
│   ├── data-foundation/     # 独立数据底座：Asset/Contract/Pack Schema、Catalog SQLite、BlobStore、HF/S3 分发、SQL on FHIR 与可选 DuckLake
│   └── agent-mirage/        # 可选 Mirage 只读 VFS 探索（6 挂载点 + Case Truth 硬隐藏）与虚拟 clinmesh CLI 适配包
├── data/                    # 仓内单一受控目录：manifests/、hospital-packs/、imaging/、pathology/、recipes/、view-definitions/
├── docs/                    # 顶层 8 份全大写核心文档，以及 guides/、architecture/、engineering/、ontology/、glossaries/、decisions/、memory/、research/ 等二级目录
├── scripts/                 # ci/、dev/（含 exit code 75 受管重启）、verify/（AST 边界、表所有权、UI、文档、本体门禁）
└── .agents/                 # 本机开发 skills（不纳入 Git）
```

后端由薄 `src/kernel/` 与 21 个自包含 `src/modules/<id>/` 组成（原平铺 `src/application/` 与 `apps/web/src/app/` 均已退役并由 `verify-package-boundaries.ts` 禁止回流，[app.ts](../../apps/server/src/app.ts) 收敛为极薄挂载与 `503 MODULE_DISABLED` 入口）：`kernel` 提供 `SqliteUnitOfWork`、`CommandExecutor`、`FhirRepository`、`DomainEventBus`、`OutboxDispatcher`、`PortRegistry`、`table-ownership.ts`、`RuntimeAssemblyStore` 与 `ModuleHost`；L1 模块 `identity`、`hospital-catalog`（含 `HospitalPackService` 与 `ReferenceProviderPort`）与 `data-governance` 承载认证、本院配置包与数据目录/Policy Gateway/Sources/Profiler/Pack/装配控制面；L2 临床模块 `cds`、`diagnostics`、`pharmacy`、`billing`、可选 `drg-cn`、`outpatient`（原门诊主干及拆分专项服务）与 `inpatient` 仅通过显式 Port 与共享事务协同，消除循环引用；L3 `case-simulation` 拥有来源中性 `GoldenCaseCompiler`、`CasePackMaterializerService`、`VirtualPatientService`、`ClinicalBenchmarkService`、`ScenarioService`、Persona 与模拟器，L3 `analytics` 拥有共享 DuckDB 语义查询/Perspective/Mosaic 沙箱网关，L3 `clinical-data` 拥有不可变 `Patient Record Snapshot` 与 `Collaboration Trajectory` 投影；L4 `agent-runtime` 拥有 `pi-durable` 会话、工具投影（含 App Builder / Data Studio / Research Studio 工具）、Artifacts、模型用量与反思闭环，并与 7 个 L4 可选模块 `voice`、`fhir-interop`、`lakehouse`、`agent-mirage`、`applications`、`compute`、`research` 解耦装配。

模块依赖方向由 AST 静态门禁强制守卫：模块间只能导入目标模块的 `index.ts` 与 `ports.ts`；`modules/*/domain/` 禁止导入 Hono、React、SQLite/Drizzle 驱动或环境变量；SQL 扫描拒绝跨模块访问非己有表；`@clinmesh/data-foundation` 零依赖 Mirage、Hono 或 React；前端 `apps/web/src/features/*` 与共享包约束见[前端架构](frontend-architecture.md)。

## 领域边界

| 领域 | 主要职责 | 权威模型 | 当前状态 |
| --- | --- | --- | --- |
| Identity & Access（`identity`） | Web 用户、十岗位上下文、Workspace Membership、Agent Client/Grant、会话与策略 | 关系表 + Better Auth | 已实现 |
| Data Governance & Assembly（`data-governance` / `@clinmesh/data-foundation`） | 统一 Data Catalog SQLite、Asset/Contract/Pack 契约、务实 Policy Gateway、5 模态数据源、DuckDB Data Profiler、Local/S3/R2/HF/HTTPS 离仓分发、可选 `lakehouse`、Runtime Assembly Profile 与受管重启回退 | Catalog SQLite + 可选 DuckLake / BlobStore + `.data/runtime-assembly.json` | 已实现 |
| Workspace, Simulation & Benchmarks（`case-simulation`） | 来源中性 `Case Source -> Golden Case / Case Pack -> Case Run`、三段式 `Virtual Patient Case`、无头三组协作评测与 Skill 回归门禁、隔离、虚拟时钟、Case Truth、Persona、Investigation Snapshot、Action Trace 与 Epoch 重放 | 领域表 + 私有 Case Store | 已实现 |
| Shared Analytics & Clinical Data Projections（`analytics` / `clinical-data`） | 共享 L3 DuckDB 语义分析、Perspective Virtual Server Arrow IPC、单快照只读 Mosaic 沙箱、纯观测专病队列及跨 `Epoch` 不可变 `Patient Record Snapshot` / `Collaboration Trajectory` 导出与人工改写 Diff | DuckDB 只读视图 + 跨 Epoch 领域表 + BlobStore / Catalog | 已实现 |
| Clinical Apps, Compute & Research Studio（可选 `applications` / `compute` / `research`） | `/apps` 双信任域应用平台、本地持久化 `Compute Job`（`trusted-sql`/`local-uv`/`container-isolated`）、论文与 58 份指南统一检索、`Evidence Record`/`LLM Wiki`、课题双层 `Independent Verifier` 与 `Research Bundle` | 跨 Epoch 领域表（`exploratory-research-only` 防火墙）+ BlobStore / Catalog | 已实现 |
| Organization & Catalog（`hospital-catalog`） | 声明式 `Hospital Configuration Pack`（`cn-renhe-general`）、Epoch 版本冻结、科室/病区/诊室/床位/目录与 `ReferenceProviderPort` | FHIR native + 床位互斥表 + Reference/Guideline SQLite | 已实现 |
| Patient & Visit（`outpatient` / `inpatient`） | 患者标识、门诊持久挂号、住院登记入科、转床转科、候诊与岗位工作队列 | Patient/Encounter/Task 为 FHIR native；挂号与住院聚合为 domain native | 已实现 |
| Clinical Ordering & Execution（`outpatient` / `inpatient` / `pharmacy` / `diagnostics`） | 门诊诊断/检查/处方、住院诊断/长期与临时医嘱/护士校对与给药、手术计划与同台 PCI 耗材核实 | FHIR native + Task + domain native 聚合 | 已实现 |
| Clinical Results & EMR（`diagnostics` / `outpatient` / `inpatient`） | 生命体征、标本、检验/功能检查/放射/病理报告、已阅与更正；病历草稿、签署修订与住院病案归档 | 正式临床资源与签署件为 FHIR native；草稿与病案归档快照为 domain native | 已实现 |
| Charging, Payment, Insurance & DRG（`billing` / 可选 `drg-cn`） | Account/ChargeItem、合并与分次收款、原款退款、财务更正、患者合成医保待遇、CHS-DRG 预分组与医保办模拟核定 | Account/ChargeItem 为 FHIR native；收退款、医保待遇与 DRG 为 domain native | 已实现（合成模拟） |
| Clinical Decision Support（`cds`） | 确定性临床风险算子、医嘱组套预筛、双层事中质控与离线指南全文检索 | 纯函数 + 只读端口 + Guideline SQLite | 已实现 |
| Inventory（`pharmacy`） | 门诊与住院发药批次扣减及不可变库存移动（不含调拨、盘点与追溯码） | domain native + InventoryItem 投影 | 最小子集已实现 |
| Integration, Audit, Agent, Voice & Mirage（`agent-runtime` / 可选 `voice` / `fhir-interop` / `agent-mirage`） | LIS/放射/病理/支付模拟与持久 outbox；`audit_log`/AuditEvent/Provenance；内置 `pi-durable` 助手与 UI 桥接、可选百炼语音代理、可选 FHIR 只读面、可选 Mirage VFS/虚拟 CLI、CLI 与运行时 Skills | domain native + FHIR 投影 + 应用层 adapter | 已实现 |

<a id="15-首期实现状态"></a>

## 当前实现状态

### 运行、端口与协议

- Node.js Hono 进程统一监听 `51868`，Web 开发热更新使用 `51888`，以单实例进程及本地 SQLite 文件运行。
- Better Auth 禁止公开注册，启动时幂等 seed 十个合成演示账户（挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办、管理员）；人类请求实时重验 Membership、Practitioner Role 与活动 Workspace/Epoch，Agent CLI 请求实时重验短期单岗位 Capability Grant（原始 token 不落库）。
- `/fhir/R5/metadata` 仅声明已实现的 R5 `5.0.0` `read`、`vread`、`history-instance` 和白名单 `search-type`；当前资源、SearchParameter 与负面保证见 [FHIR 与 Command 合同](fhir-and-commands.md#52-只声明真实能力)。
- `clinmesh` CLI 从 `hisOperationCatalog` 生成全部业务命令和五个只读 FHIR 操作，支持离线目录发现、schema 检视、human profile、Agent Grant 和 Command receipt 恢复；`apps/cli/skills/` 下的九个 `clinmesh-*` 运行时 Skills 与真实 Catalog 保持漂移受测。

### 业务与前端覆盖

- **门诊闭环**：管理员准备固定 PCI 或心肾专病 `Authored Case Pack` 后，经挂号、分诊、文字／语音自由问诊、12 字段首版病历正式电子签名与主诊断确认前置开单门禁、独立检验／无像素心电心超／胸片与胸部 CT／乳腺切片病理会诊开立与预付费放行、报告已阅与更正、本院药房或外延处方（及无需用药结论／未调剂撤回）、签后病历线性修订、七项门禁完诊、合并或分次收退款与品规级合成医保待遇，最终在药房发药及取消检查退款责任结清后完成 Scenario Run。
- **住院闭环**：支持门诊住院证转收与直接入院、护士接诊分床与转床互换、住院主次诊断与入院病情、长临／PRN 医嘱与集中校对停嘱、按采血管合管送检、住院药房集中发药与护士实测给药／宣教、连续阅片已阅、三方转科、六要素手术通知单与结构化知情同意、同台冠脉造影转 PCI、台内基数用药与术中专科护理联动、耗材预留与净差额核实、出院医嘱与出区召回、首次冻结结算与医保待遇、清床、病案首页提交审核归档、CHS-DRG 3.0 条件分组推演、医保办模拟核定及结算／归档后关联财务与医保更正。
- **Web 多空间工作台、数据与科研工作室及内置临床助手**：十岗位工作台收敛为共享 `shell/` 与 14 个按域对齐的 `features/*`，共用 `@ui-sdk/react` 原语与响应式卡片架构、左侧多空间 `AppRail` 六大主空间（临床工作台 `Alt+1`、全屏聊天 `/chat` `Alt+2`、个人智能体 `/agents` `Alt+3`、科研工作室 `/research` `Alt+4`、自定义应用 `/apps` `Alt+5`、数据工作室 `/data` `Alt+6`）与设置中心（`/settings`）、全局 `Ctrl+K` 命令面板、6 套内置外观主题与零 JS 本地主题包；`/data` 提供资产目录/Policy 模式、5 模态数据源、虚拟患者管理台、临床数据导出、四引擎懒加载 Explorer（主包 0 KiB）与画像/计算作业监控，`/research` 提供论文与 58 份指南联合检索、`Evidence Record`/`LLM Wiki`、课题双层校验与 `Research Bundle` 审阅，`/scenario-data` 提供合成患者库、虚拟患者与三组协作评测回归台；设置中心提供 `modulesAndPacks`（21 模块拓扑、8 个可选模块切换、受管安全重启与回滚告警、数据包热切换）与 `artifactRemotes`，并内置右侧 `pi-durable` 临床助手、Agent Presence 视觉特效、阿里云百炼实时语音交互及可选 `@clinmesh/agent-mirage` 只读 VFS 探索。

## 跨领域架构保证与风险缓解

| 关键风险 | 架构保证与缓解机制 |
| --- | --- |
| 把“支持 FHIR”泛化为全量通用服务器或双向写 | 注册表唯一声明 `owner_kind`、交互与 SearchParameter 白名单；`domain-projection` 只读，未知搜索参数返回 `400 OperationOutcome` |
| SQLite 单 writer 锁竞争或跨世代串扰 | 同步 Command 采用小于 1 秒的短 `BEGIN IMMEDIATE` 事务（外部网络与人工审批全部留在事务外）；所有运行表主键、外键、Search 索引与分页游标均绑定 `workspace_id + epoch` |
| 客户端超时、重试或崩溃造成重复扣费/开单/发药 | 全部写 Command 强制幂等键与 expected version（或冻结预览 token）；未知结果先查原 Command receipt 或原支付/退款尝试，禁止盲目换键重发 |
| 进程重启或错用备份导致状态回退与重号 | 持久 outbox 租约恢复异步事件；数据库 CLI 校验 schema、外键、完整性与 canonical state hash，受控恢复强制合并最新发行权威的按日门诊号高水位（见[存储与事务](storage.md#database-operations)） |
| 临床助手越权、误改医生手改字段或未经确认提交高危动作 | 硬黑名单禁止 `auth.*`、`agent.*`、`[data-agent-hidden]` 与 `[data-agent-secret]`；所有高风险临床与财务写入均通过 `pi-durable` Park 挂起，等待登录人类显式确认后以人类会话权限校验提交 |
| 模型或语音服务不可用影响医院核心读写 | 普通 HIS 读写、专病病例包、确定性评分、组套预筛与双层质控均不依赖外部模型；未配置百炼密钥时语音自动降级为浏览器 Web Speech API |
