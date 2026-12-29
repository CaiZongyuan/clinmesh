# 系统范围与拓扑

本文拥有系统定位、模块与数据职责、单实例部署拓扑、当前实现范围及跨领域架构保证。系统总入口见[系统架构](../ARCHITECTURE.md)，医院业务全景见[医院业务全景](../BUSINESS.md)，统一业务语言见[词汇表索引](../../GLOSSARY-MAP.md)，数据与素材边界见[数据架构与素材边界](../DATA.md)，业务验证要求见[测试策略](../TESTING.md)。

<a id="0-执行摘要"></a>

## 执行摘要

ClinMesh 不是生产医院信息平台，也不是完整 FHIR Server 产品。它以“一套代码、两轴装配（`worldMode × capabilityScope`）”的单进程模块化单体支持可重复、可审计的医院仿真闭环（`sandbox`，默认演示配置 `m1-outpatient` 聚焦门诊闭环，可切换为 `full-hospital` 开放全院能力）与合规初始化后的真实世界专科轻量部署演练及院内接入联调（`live × specialist-lite`，含 P-01 / P-02 / P-03 三套预设，不接真实患者），让人类岗位在单实例多空间 Web 工作台（`apps/web`：`shell/` + 13 个 `features/*` + 5 个懒加载 `plugins/*`）、独立患者端（`apps/patient-h5`：`/p/*`）、内置 `pi-durable` 临床助手经 `@ui-sdk/react` 原位辅助与建议起草、可选 `@clinmesh/agent-mirage` 只读 VFS 探索与虚拟 CLI、以及任务 Agent 经 `clinmesh` CLI 完成同一套中国公立医院业务交接。当前发布覆盖双层模块化单体边界（7 个共享包，含医患共用的 `@clinmesh/openui` + 服务端薄 `kernel/` 与 L1–L4 共 24 个规范模块，含 3 `core` + 12 `domain` + 9 个可独立删除的 `optional` 插件）、8 项运行时部署策略与服务端加密凭据存储、11 个院内集成窄端口契约与内核入站可靠性管线、外部报告线性修订链与跨期病灶定锚、院内术语映射 `propose` 审核工作流、非对称诊间单点拉起、OpenTelemetry 埋点与独立 `/metrics` 监听、预问诊任务与交接、后台病历整理与门诊诊疗建议、多岗位普通门诊闭环、住院全链路（登记入科、床位、医嘱与给药、按采血管合管送检、手术与同台造影转 PCI、台内基数用药与耗材核实、出区结算清床与召回、病案首页归档、CHS-DRG 分组推演与医保办模拟核定）、统一数据底座与黄金病例治理、内置 `pi-durable` 临床助手、阿里云百炼与院内语音交互、Agent CLI、门诊业务本体切片及 Rspress 交互式文档门户。

```text
React 19 SPA (apps/web: shell/ + 13 features/* + 5 lazy plugins/* · @ui-sdk/react · AppRail · 临床助手 · 语音 · 模块/策略设置) & apps/patient-h5 (/p/* · React 19)
   |
   +-- /fhir/R5/* --------------- FHIR R5 只读互操作 API（可选插件 fhir-interop，按切片裁剪 29/13/10/7/6 类资源；p-03 含门诊 13 类）
   +-- /api/his/v1/* ------------ 显式业务 Query / Propose / Command API（含业务时钟、参考数据、部署策略、接入评估、术语映射、入站运维、外部报告、病灶定锚与诊间拉起）
   +-- /api/sim/v1/* ------------ 场景、虚拟时钟编排、黄金病例包与管理员重置 API（仅 sandbox）
   +-- /api/data/v1/* ----------- 资产目录、Pack 生命周期、可选远端分发（remote-distribution）与可选湖仓（lakehouse）API
   +-- /api/assembly/v1/* ------- Runtime Assembly Profile v2、11 端口＋9 插件＋8 部署策略＋拉起签名能力矩阵与受管安全重启 API
   +-- /api/settings/v1/credentials/* -- 服务端 AES-256-GCM 加密凭据管理 API（浏览器零密钥持久化）
   +-- /api/auth/* -------------- Web 会话、请求级执业岗位与一次性职工激活
   +-- /api/agents/* ------------ pi-durable 双智能体会话、SSE、能力清单、审批与 UI 桥接 API
   +-- /api/open-artifact/* ----- 可选协作画布代理与 SSE API（可选插件 collaboration-canvas）
   +-- /api/agent/mirage/v1/* --- 可选 Mirage 只读 VFS 探索与虚拟 CLI API（可选插件 agent-mirage，仅 sandbox）
   +-- /api/medical-spatial/v1/* - 可选三维影像侧车租约控制面与临床只读 CT 桥接 API（可选插件 medical-spatial，人类专属）
   +-- /api/voice/* ------------- 阿里云百炼 Paraformer 实时 STT (WS) 与 Sambert TTS API（可选插件 voice）
   +-- /api/agent/v1/* ---------- Agent Client 与 Capability Grant 管理 API（受 external-agent-grants 策略约束）
   +-- [独立回环监听器 /metrics] -- Prometheus 低基数指标（默认 127.0.0.1:9464；主端口 /metrics* 返回 404）
            |
            v
     ModuleHost (register→link→start · 24 模块 · 11 窄端口 / 同事务钩子 / Outbox) -> 薄 kernel (CommandExecutor / UnitOfWork / BusinessClock / DeploymentPolicy / CredentialStore / InboundReliability / ClinMeshTelemetry)
                                                                                 |
                      +-----------------------------------+----------------------+-------------------+
                      v                                   v                      v                   v
             FHIR Resource Store                 HIS 领域表（一表一主）      persistent outbox    Data Catalog SQLite
                      +------- Operational SQLite (single writer) -------+                      可选 DuckLake / BlobStore / 独立加密凭据文件

     只读参考与素材边界：Reference SQLite（ICD-10/药品/检验） · Guideline SQLite（58 份指南） · 本地影像与病理素材目录
```

核心架构决策如下：

1. **FHIR 版本固定为 R5 `5.0.0`。** 项目 canonical base 固定为 `https://caizongyuan.github.io/clinmesh/fhir`；借鉴 Medplum 等开源实现时保持自有精简 R5 边界，不混入 R4 服务端模型。
2. **标准接口和业务命令分层。** FHIR API 用于标准资源读取、版本历史和白名单搜索；所有业务写入由 `/api/his/v1`、`/api/sim/v1` 或受控 `/api/agent/v1` 的显式 Command 完成，禁止客户端用通用 CRUD 编排挂号、医嘱、发药或收退款。
3. **按资源确定唯一权威数据源。** 标准临床和主数据以 FHIR JSON 为权威；库存、医保、收退款、住院聚合、仿真运行等领域以规范化关系表为权威并生成只读 FHIR 投影，禁止双向修改。
4. **严格声明真实能力。** 只实现资源能力注册表列出的交互和 SearchParameter canonical，不支持的参数返回 `400 OperationOutcome`。
5. **单 Node.js 进程与本地四类存储隔离。** Hono 在单进程内服务 API、SSE/WebSocket 与 Web 静态产物；`Operational SQLite` 独占可变 HIS 业务事实，`Data Catalog SQLite` 统一管理资产目录与契约，可选 `DuckLake` Parquet 湖仓（`@duckdb/node-api`）与 `BlobStorePort`（本地 `.data/blobs/` 或 S3/R2 兼容对象存储）按需承载分析宽表与离仓大对象，独立只读 Reference SQLite 与 Guideline SQLite 提供参考目录与指南检索。多端原生壳、远程主业务数据库和多实例并发写入均不在当前实现范围（远期规划见[演进路线图](../ROADMAP.md)）。
6. **仿真与来源中性病例是一等领域，评测 Runner 后置。** 每个 `Case Run` / `Scenario Run` 绑定 `Workspace`/`Epoch`（冻结当期医院配置包与参考库版本）、虚拟时钟、来源中性 `Case Source -> Golden Case / Case Pack`、私有 `Case Truth`、`Patient Persona`、冻结的 `Investigation Result Snapshot` 和 `Action Trace`；标准化无头评测评分框架列于[演进路线图](../ROADMAP.md)。
7. **一个 Encounter 贯穿单次门诊，住院多维状态分立。** 门诊结构化病历签署前置为现代门诊开单门禁并独立于 Encounter 完诊，药品支付与发药在完诊后推进 Scenario Run；住院的行政在院、财务结算、清床与病案归档彼此独立。
8. **内置智能体与 CLI 共用同一业务内核。** 内置 `Clinician Assistant` 运行在服务端 `pi-durable` 运行时中，通过 `hisOperationCatalog`、`GET /api/agents/capabilities` 委托能力投影、按需工具发现（默认关闭的可选只读代码执行仅在管理员开启后编排 `mode: 'query'` 查询）与 `@ui-sdk/react` UI 桥接协同工作，临床写入只可提议，医生在工作面签批；`clinmesh` CLI 从同一 Operation Catalog 生成命令树并受短期单岗位 `Agent Capability Grant` 约束。

<a id="1-背景与目标"></a>

## 背景与目标

### 产品定位

当前消费者包括通过多空间 Web 工作台操作十一个合成医院岗位（挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办、随访护士、管理员；`sandbox × full-hospital` 默认演示配置 `m1-outpatient` 下关闭随访护士岗与住院岗位能力，后者覆盖住院医生、病区护士、病案人员与医保办）的人类用户、嵌入工作台的内置 `Clinician Assistant`、以及通过 `clinmesh` CLI 持单岗位短期授权执行的任务 Agent；LIS、放射与病理系统执行者作为受控系统 Actor 参与同一 Scenario Run。内置助手可读取可见临床事实、导航、起草与预填表单，高风险正式临床与财务提交必须由登录人类确认；任务 Agent 仅执行 Grant allowlist 允许的显式操作与只读 FHIR 查询。

### 必须满足

- 覆盖普通门诊与住院核心诊疗、检查检验、处方医嘱、药房调剂、收退款、合成医保待遇、病案归档及 CHS-DRG 分组核定语义。
- 对外提供版本明确、能力可发现、错误可解析的只读 FHIR R5 JSON API，以及带受信 Actor context、状态机校验、幂等、expected version、历史版本和审计的共享业务 Command。
- 为内置 `Clinician Assistant` 提供持久化 `pi-durable` 会话、委托会话与只提案边界、UI 桥接与 Context Inspector；为外部任务 Agent 提供可发现、schema 驱动、可恢复且按单岗位授权的 HIS CLI。
- 在单个 Node.js 进程中使用 file-backed SQLite，支持有序迁移、受控备份恢复、持久 outbox、隔离运行、Epoch 重置与确定性重放。
- 所有运行期数据严格遵守[两区数据合规红线](../DATA.md)，不连接真实医保、支付、短信、邮件、LIS、PACS 或电子票据平台；Zone 2 允许导入授权开源数据集与已完成去标识化的真实病例（强校验 `Data Classification` 与 `De-identification Attestation`），公开授权且已去标识的放射与病理素材不进入 Git、SQLite、日志或模型输入。

<a id="14-明确不做"></a>

### 明确不做

- 生产级 HIS、真实诊疗、真实费用结算或未脱敏原始 PHI 存储。
- 原生 Electron 桌面端、Expo / React Native 移动端、离线写入或多端界面复制（远期评估方向见[演进路线图](../ROADMAP.md)）。
- 外部宿主插件集成（DSH / AG-UI Gateway）、MCP 服务端、OAuth/SMART Agent 凭证及完整无头自动化评分引擎（当前内置 `pi-durable` 临床助手、可选 `@clinmesh/agent-mirage` 只读 VFS 与私有 Capability Grant CLI 为已实现边界；后续协议投影见[演进路线图](../ROADMAP.md)）。
- Cloudflare Worker、D1、Queues、PostgreSQL、Supabase、远程主业务数据库 adapter、跨库事务或多实例并发写入（S3/R2 兼容对象存储仅用于离仓 `BlobStorePort` 与 `clinmesh.pack.v1` 便携包分发）。
- 全国各省真实医保平台接口协议；完整 LIS、RIS/PACS、DICOM 归档、DICOMweb、手术麻醉、输血、院感、ICU、消毒供应或财务 ERP（胸片、胸部 CT 平扫阅片闭环与乳腺切片病理会诊为已实现窄范围，见[检验、检查与报告](examinations-and-reports.md)与[影像素材与病例影像准备](simulation.md#107-影像素材与病例影像准备)）。
- 完整 FHIR R5 资源全集、完整 Search、通用 FHIR 写入、自定义 FHIR Operation、Bulk Data 或正式合规认证。
- 临床图片、PDF、扫描件或其他 Binary 附件存储；签署文书仅保存受验证的结构化 FHIR JSON（影像与病理像素不属于附件，见[文书与附件边界](storage.md#98-文书与附件边界)）。

## 总体架构决策

<a id="31-模块化单体"></a>

### 模块化单体

系统采用双层单进程模块化单体（7 个共享 `packages/*` DAG + 后端薄 `apps/server/src/kernel/` 与 L1–L4 共 24 个规范模块：3 `core` + 12 `domain` + 9 个可独立删除的 `optional` 插件），不拆微服务；模块间仅经公开 `index.ts`、`ports.ts` 显式同步 Port、内核 `InTransactionHookRegistry` 同事务钩子或持久 Outbox（含缺消费方显式策略）交互，Operational SQLite 实行 100% 一表一主所有权，由 TypeScript AST 静态依赖、SQL 扫描、54 条跨模块 SQLite 外键棘轮（`LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST = 54`）、清零后的跨世界导入门禁（`LEGACY_WORLD_IMPORT_ALLOWLIST = 0`）、插件物理隔离门禁、协议解析依赖禁入核心门禁、同事务钩子方向门禁与生产源码隔离门禁（`pnpm verify:boundaries`）及生产产物门禁（`pnpm verify:prod-artifacts`）强制守卫，详见[模块化单体与双轨包加载决策](../decisions/implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)、[W1 L0 内核原语总览](../decisions/implemented/architecture/2026-12-08-w1-l0-kernel-primitives-overview.md)、[全量模块自装配与切片重载决策](../decisions/implemented/architecture/2026-12-08-full-module-self-assembly-and-slice-runtime.md)与[Medical Spatial 可选侧车插件决策](../decisions/implemented/architecture/2026-12-29-medical-spatial-optional-plugin.md)：

```text
L4 智能交互与可选插件层：agent-runtime · optional(voice / fhir-interop / collaboration-canvas / imaging-viewer / lakehouse / agent-mirage / medical-spatial)
L3 临床与仿真编排层：    clinical-proposal · longitudinal-care · case-simulation（仅后者限 sandbox）
L2 临床核心与扩展层：    clinical-evidence · cds · diagnostics · pharmacy · billing · optional(drg-cn / remote-distribution) · previsit · outpatient · inpatient
L1 基础与配置层（core）：identity · hospital-catalog · data-governance
L0 薄技术内核 (kernel/)：UnitOfWork · CommandExecutor · FhirRepository · BusinessClock · ClinicalRequestContextRepository · InTransactionHookRegistry · Outbox · InboundReliabilityService · DeploymentPolicyService · ServerCredentialStore · ClinMeshTelemetry · CAPABILITY_PORT_TOKENS · ip-address-guard · table-ownership · ModuleCatalog · RuntimeAssemblyStore · OptionalModuleLoader · ModuleHost
```

启动入口（生产主入口 `createClinMeshServerRuntime` 与测试／内嵌入口 `createClinMeshRuntime`）在打开或创建 SQLite 与执行迁移之前，先只读解析 `.data/runtime-assembly.json`（`Runtime Assembly Profile` v2，内存读兼容历史 v1，支持 6 套固化预设：`full-hospital`、`specialist-lite`、`p-01`、`p-02`、`p-03`、`previsit-only`）并与库内不可变 `workspace.world_mode` 做零写入世界与管理员一致性校验：跨世界混库以 `WORLD_MODE_MISMATCH` 拒绝，`live × full-hospital` 以 `LIVE_FULL_HOSPITAL_NOT_ALLOWED` 拒绝，`live` 模式传入 `CLINMESH_DEMO_PASSWORD` 以 `LIVE_DEMO_PASSWORD_FORBIDDEN` 拒绝，`live` 模式未先经 `pnpm --filter @clinmesh/server live:init` 初始化或缺少已激活管理员以 `LIVE_ADMINISTRATOR_REQUIRED` 拒绝，上述拒绝均不进入安全模式且对数据库与配置文件零写入；经空库初始化完成建库与首位管理员创建的 `live × specialist-lite`（P-01 / P-02 / P-03）可直接启动用于部署演练与院内接入联调（不接真实患者，详见[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动决策](../decisions/implemented/architecture/2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)）。在 `sandbox × full-hospital` 之上，独立维度 `demoProfile`（`m1-outpatient` / `full-hospital`，通过 `CLINMESH_DEMO_PROFILE` 或 `runtime-assembly.json` 切换，见[部署指南](../guides/deployment.md#2-配置开发或部署环境)）统一收口演示范围：本地源码开发默认 `m1-outpatient`，关闭照护计划、随访工作项与运营台、随访护士岗、患者随访与结果页、长期入组与多包操作、病理会诊与住院岗位 7 项能力（详见[首期门诊演示配置决策](../decisions/implemented/architecture/2026-12-17-m1-demo-profile-configuration.md)）。全部 24 个服务端模块均由 `ModuleHost` 依据 `CLINMESH_MODULE_CATALOG`、收窄后的硬前置 `requires`／可选协作 `optionalConsumes` 与 `worlds` 做拓扑与世界一致性校验，按 `register → link → start` 三阶段完成全量自装配（含延迟可选端口代理、`PortRegistry` 11 窄端口统一遥测包裹、消费方定义反向端口注入、同事务钩子挂载、Outbox 缺消费方显式策略以及全部模块 `start` 后统一开启同步内核任务），并由宿主统一挂载未启用模块的 `503 MODULE_DISABLED` 路由守卫、同步收缩可调用操作发现面与助手工具投影。9 个 `optional` 插件（`drg-cn`、`remote-distribution`、`voice`、`fhir-interop`、`collaboration-canvas`、`imaging-viewer`、`lakehouse`、`agent-mirage`、`medical-spatial`）经 `OptionalModuleLoader` 与前端 `plugin-registry.tsx` 按需动态加载并支持物理删除目录，尝试启用未安装插件确定性返回 `PLUGIN_NOT_INSTALLED`；`sandbox × full-hospital` 默认开启 `drg-cn`、`voice`、`fhir-interop`、`imaging-viewer` 4 插件、关闭其余 5 插件，`specialist-lite` 及全部 `live` 预设默认关闭全部 9 插件（详见[可选插件迁出与预设默认状态统一决策](../decisions/implemented/architecture/2026-12-08-optional-plugins-extraction-and-preset-defaults.md)）。`createClinMeshRuntime` 无显式切片配置时默认以 `full-hospital × sandbox` 启动并保持既有返回形状，传入显式 `assembly` 切片配置时仅启动请求模块子集并支持外部端口适配器、外部 Outbox 处理器与 `privateClinicalOperators` 注入；`/api/assembly/v1/profile`（仅管理员）与 `/api/assembly/v1/capabilities`（全体已登录职工）统一暴露 11 端口（含实时 `syncStatus`）、9 插件、8 项部署策略与 `launchSignature` 能力矩阵。修改模块开关后在受管运行器下经 `exit code 75` 安全重启并由 Windows Job Object 仅重启服务端；若新启用可选插件装配失败（非未安装错误），自动回滚至 `last-known-good` 快照降级启动。

### 待签批变更装配

除 `previsit-only` 外，其余 5 套预设（`full-hospital`、`specialist-lite`、`p-01`、`p-02`、`p-03`）均默认启用 `clinical-proposal`；其中除 `p-01` 外，其余 4 套预设均默认启用 `longitudinal-care`，其唯一硬依赖是 `identity`。L3 拥有变更、分组与结构化指令回执，经门诊、住院、医技和药事模块公开端口调用组执行器。低层定义扩展点，L3 在 `link` 阶段注入旧草稿保护、执行中转交拦截、完诊与离院关闭及下游退回通知，禁用时低层无需反向依赖。专科轻切面和 P-01 在缺少内置药房、医技与可写外部提供方时使用[结构化指令](clinical-workflows.md#执行绑定与恢复)。

L0 提供[嵌套命令与静默事务](storage.md#sqlite-事务)、原回执查询和第 ② 档操作提议分发；L1 `identity` 提供[请求岗位与照护团队裁决](security-and-reliability.md#照护团队与请求级执业岗位)。L4 助手只通过委托身份提出建议，不代替医生签批。

<a id="32-多种-adapter一个业务内核"></a>

### 多种 adapter、一个业务内核

| 接口 | 消费者 | 用途 | 是否作为业务权威入口 |
| --- | --- | --- | --- |
| FHIR R5 REST（可选插件 `fhir-interop`） | 标准客户端、集成测试 | 按当前切片裁剪后的标准资源读取、查询和历史（`full-hospital` 29、`specialist-lite` 13、`p-01` 10、`p-02` 7、`p-03` 不含门诊 7／含门诊 13、`previsit-only` 6 类；未签署 `Composition` 不暴露） | 只读互操作面，不是业务写入口 |
| HIS / Sim Query / Propose / Command API | Web 工作台、内部编排、系统主体 | 医院业务聚合查询、非生效 `propose` 提案、受控状态变迁与诊间单点拉起（`POST /api/his/v1/launch/context-exchange`） | 是 |
| 数据治理、装配与加密凭据 API（`/api/data/v1/*` · `/api/assembly/v1/*` · `/api/settings/v1/credentials/*`） | 管理员设置页、全体已登录职工（`/capabilities`）、`clinmesh data` CLI | Data Catalog、Pack 生命周期、可选远端分发（`remote-distribution`）、可选湖仓（`lakehouse`）、Profile v2、11 端口＋9 插件＋8 部署策略＋拉起签名只读能力矩阵、服务端加密凭据存储与受管重启 | 管理员控制面与全员只读矩阵；不旁路临床状态机 |
| 内置 Agent Sessions 与可选协作画布 API（`/api/agents/*` · `/api/open-artifact/*`） | Web 内置临床助手、全屏聊天与个人智能体空间 | `pi-durable` 持久会话、SSE 推送、按切片收缩的工具投影、UI 桥接、非临床审批与可选 `collaboration-canvas` 插件代理 | adapter；不代执行临床签批 |
| 可选 Mirage 探索 API（`/api/agent/mirage/v1/*`） | 可选 `@clinmesh/agent-mirage` 探索会话（仅 `sandbox`） | 6 个只读 VFS 挂载（硬隐藏 `Case Truth`）与虚拟 `clinmesh` CLI | adapter；POSIX 写禁止，业务写入路由回 `OperationClient` / `CommandExecutor` |
| 可选三维影像侧车 API（`/api/medical-spatial/v1/*`，可选插件 `medical-spatial`） | `/research` 三维影像工作台、设置页、门诊与住院胸部 CT 报告页 | 无头 Core 回环侧车状态与租约控制面（`/status`、`/sessions`、`/leases/:leaseId/{renew,release}`）、同源白名单 Core 代理（`/leases/:leaseId/core/*`）及临床只读 `.dcm` 桥接（`/studies/:studyId/sessions`），严格人类专属并遵守 `DeploymentPolicyGuard` | 侧车控制、同源代理与只读桥接；工作空间隔离于 Zone 2 `.data/medical-spatial/`，不写入业务库 |
| 语音服务 API（`/api/voice/*`，可选插件 `voice`） | 门诊问诊与助手输入框 | 阿里云百炼 Paraformer 实时 STT（WebSocket）与 Sambert TTS（受 `cloud-and-browser-voice` 部署策略约束） | 交互适配层；转写文本仅入草稿，不直接写病历 |
| `clinmesh` CLI + Agent Grant API | 人类运维、任务 Agent、合约测试 | Catalog 发现、HIS Query/Propose/Command、只读 FHIR、`data` 治理命令与 receipt 恢复 | adapter；复用现有 HTTP 与 Command owner |
| 独立指标监听器（`/metrics`，默认 `127.0.0.1:9464`） | 院内 Prometheus 监控采集 | 输出低基数运行指标（主业务端口请求 `/metrics*` 固定返回 `404`） | 纯只读可观测性端点，不含临床正文或密钥 |

Web 工作台、内置临床助手和 `clinmesh` CLI 最终调用相同的 Query 与 Command handler。未来扩展无状态 MCP 或跨语言操作面时，同样只投影同一业务契约，不在路由层复制状态机或直接写库。

<a id="33-权威数据所有权"></a>

### 权威数据所有权

系统按四个互不混写的边界管理数据：不可变来源档案（`Case Source` 与 `Synthetic Patient Profile Revision`）拥有独立只读外部病历命名空间；`Index Encounter` 及其关联资源构成私有 `Case Truth`；本院诊疗运行事实保存在 `Operational SQLite` 的 FHIR R5 与单主所有权领域表；统一资产契约与血缘归 `Data Catalog SQLite`，可选分析宽表归 `Clinical Lakehouse`（DuckLake Parquet），大对象归 `BlobStorePort`，全国疾病、药品、检验目录与指南全文分别保存在只读 Reference SQLite 与 Guideline SQLite。外部来源记录永不伪装成本院签署/执行记录，参考目录行也不复制进 operational SQLite，汇总见[数据架构与素材边界](../DATA.md)。

每类对外 FHIR R5 资源在能力注册表中声明唯一所有权：

| 所有权 | 资源/聚合 | 写入方式 |
| --- | --- | --- |
| `fhir-native` | Patient、AllergyIntolerance、Organization、Location、Practitioner、PractitionerRole、Encounter、Task、Account、ChargeItem、Observation、ServiceRequest、Specimen、DiagnosticReport、DocumentReference、Condition、Medication、MedicationRequest、MedicationDispense、MedicationAdministration | 只由 Case 物化或业务 Command 经模块作用域 `FhirRepository.forModule()` 创建和更新（跨模块覆写拒绝）；FHIR API 只读 |
| `fhir-native-immutable` | 已签署的 Composition、document Bundle、Provenance | 业务 Command 只创建新资源；更正创建显式修订关系，不覆盖已签实例 |
| `domain-native` | Workspace Actor、Agent Client/Grant、`pi-durable` 会话与临床记忆、Synthetic Patient Profile/Case/Persona、Investigation Result Snapshot、Consultation、Registration、[住院事实](inpatient-workflows.md)、Diagnosis Draft/Confirmation、Prescription、收退款与医保待遇账、库存账、临床草稿、模型执行与用量账本、Scenario Run、Action Trace、audit_log | 只通过 `/api/agents/*`、`/api/agent/v1`、`/api/his/v1`、`/api/sim/v1` 或内部 Command 写入 |
| `domain-projection` | AuditEvent、InventoryItem、ImagingStudy、Procedure、CarePlan | 从领域事实同事务生成，FHIR API 只读 |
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
│   ├── web/                 # Vite + React 19 多空间工作台：共享 shell/ + 13 个 features/* + 5 个懒加载可删 plugins/*
│   ├── patient-h5/          # 独立 React 19 患者端（/p/*）：预问诊、结果查看与随访（后两者在 m1-outpatient 下关闭）
│   ├── server/              # Hono 模块化单体：薄 src/kernel/ + L1–L4 共 24 个 src/modules/*（含 9 插件）+ src/adapters/ 参考适配器 + drizzle/ + config/drg/ + disease-packs/
│   ├── cli/                 # Catalog 驱动的 HIS/FHIR/data CLI、凭据 adapter 与 skills/ 十个 clinmesh-* 运行时 Skills
│   └── docs/                # Rspress 交互式文档门户、公开投影白名单（public-manifest.ts）与 scripts/ 投影校验脚本
├── packages/
│   ├── contracts/           # Zod schema、DTO、Operation Catalog、数据治理契约、Agent 能力清单、语音与 FHIR 类型
│   ├── core/                # 无平台依赖的领域纯函数、临床评分、组套预筛与客户端规则
│   ├── ui/                  # 基于 @ui-sdk/react 与 Tailwind CSS 4 的视觉原语与外观主题引擎
│   ├── openui/              # 医患共用生成式界面包（validator / clinical / patient 三子路径隔离）
│   ├── ontology/            # 自包含业务本体解析、跨模型校验与图谱查询内核
│   ├── data-foundation/     # 独立数据底座：Asset/Contract/Pack Schema、Catalog SQLite、BlobStore、HF/S3 分发、SQL on FHIR 与可选 DuckLake
│   └── agent-mirage/        # 可选 Mirage 只读 VFS 探索（6 挂载点 + Case Truth 硬隐藏）与虚拟 clinmesh CLI 适配包
├── data/                    # 仓内单一受控目录：manifests/、hospital-packs/、imaging/、pathology/、recipes/、view-definitions/
├── docs/                    # 顶层 8 份全大写核心文档，以及 guides/、architecture/、engineering/、ontology/、glossaries/、decisions/、memory/、research/ 等二级目录
├── scripts/                 # ci/、dev/（含 exit code 75 受管重启）、verify/（AST 边界、表所有权、UI、文档、本体门禁）
└── .agents/                 # 本机开发 skills（不纳入 Git）
```

后端由薄 `src/kernel/` 与 24 个自包含 `src/modules/<id>/` 组成（原平铺 `src/application/`、`src/composition/`、零订阅 `src/kernel/event-bus.ts` 与 `apps/web/src/app/` 均已退役并由 `verify-package-boundaries.ts` 禁止回流，[app.ts](../../apps/server/src/app.ts) 收敛为极薄 HTTP 与路由挂载入口，未启用模块的 `503 MODULE_DISABLED` 路由守卫统一由 `ModuleHost` 挂载）：`kernel` 提供 `SqliteUnitOfWork`、`CommandExecutor`、`FhirRepository`（含 `source_module` 应用层跨模块写守卫）、`BusinessClock`（持有无仿真外键依赖的 `scenario_epoch_state`、统一业务时钟查询 `GET /api/his/v1/workspace/clock` 与提交后的到期工作调度）、`ClinicalRequestContextRepository`（持有共享临床请求主体表 `clinical_request_context`）、`InTransactionHookRegistry`、`OutboxDispatcher`（含缺消费方显式策略）、`InboundReliabilityService`（6 类异步入站通道的游标、心跳、缺口补拉、单条死信隔离与 30 天二进制原文清扫）、`DeploymentPolicyService`（8 项外发部署策略守卫）、`ServerCredentialStore`（独立 AES-256-GCM 凭据加密与主密钥轮换）、`ip-address-guard.ts`（共享位运算 IP／SSRF 守卫）、`ClinMeshTelemetry`（OpenTelemetry JS 埋点、Pino 关联脱敏日志与低基数 `ClinMeshMetricsRegistry`）、`PortRegistry`（经 `transformOnRegister` 统一包裹 11 类窄端口遥测）、`CAPABILITY_PORT_TOKENS`（11 个能力端口单一内核级 Token 注册表与通用 `unconnected` 默认提供方）、`table-ownership.ts`、`CLINMESH_MODULE_CATALOG`、`RuntimeAssemblyStore`（Profile v2 与世界锁校验）、`OptionalModuleLoader`（动态插件加载与 `PLUGIN_NOT_INSTALLED` 拒绝）与三阶段 `ModuleHost`。L1 核心层 `identity`（认证、4 个已落库系统主体、职工账号创建与 24h 一次性哈希激活、非对称诊间单点拉起与防重放）、`hospital-catalog`（`HospitalPackService`、`ReferenceProviderPort`、`/api/his/v1/reference-data/*` 与 `hospital_concept_mapping` 术语映射审核工作流）与 `data-governance`（数据目录／Pack 控制面、装配与部署策略控制面、服务端加密凭据接口、接入评估清单与只读端点探测）；L2 临床与扩展层 `clinical-evidence`（临床事实总账与患者级主体、外院核实、专病包注册／离线考卷门禁、本地批次摄取／认人隔离区、`external_report_receipt` 不可覆盖线性修订链与 `clinical_finding_link` 跨期病灶定锚，实现 `external-evidence-source` 内置提供方）、`cds`（临床评分、质控、离线指南、住院推荐、临床提示卡与门诊后台诊疗建议 `outpatient_advice_run` / `outpatient_advice_revision`，单向依赖 `clinical-evidence` 并经端口提供考卷算分）、`diagnostics`（门诊与住院检查／检验／冠脉造影与病理，自主注册 14 类医技后台 Outbox 处理器并通过可选 `DiagnosticSimulationResolverPort` 解耦仿真真值，4 条素材预览路由仅在 `sandbox` 世界挂载）、`pharmacy`（门诊处方、住院医嘱、药事执行与自有 `pharmacy.ready` Outbox 处理器）、`billing`（门诊与住院收退款／医保源及术前耗材预留）、可选插件 `drg-cn` 与 `remote-distribution`、`previsit`（独立预问诊任务、逐轮原话与冻结交接包，支撑全院门诊与 `previsit-only` 预设）、`outpatient`（含收费门禁解耦与 `outpatient.case.direct-intake` 直入接诊）与 `inpatient` 仅通过显式 Port、同事务钩子与共享事务协同，消除循环引用；L3 `case-simulation`（仅 `sandbox`）拥有来源中性 `GoldenCaseCompiler`、`CasePackMaterializerService`、`ScenarioService`、Persona 与模拟器；L4 `agent-runtime` 拥有 `pi-durable` 会话、后台整理（`ambient_trigger_run`，见[Agent 接入](agent-integration.md#后台整理ambient-trigger)）、只读端口患者作用域解析、按启用模块与世界模式收缩的工具投影、Artifacts、内置助手与 BYOK 统一模型用量记账（开发期反思工具与前端组件目录在生产构建彻底剥离，由 `pnpm verify:prod-artifacts` 守卫），并与 7 个 L4 可选插件 `voice`、`fhir-interop`、`collaboration-canvas`、`imaging-viewer`、`lakehouse`（含前端临床科研空间）、`agent-mirage`（仅 `sandbox`）、`medical-spatial`（三维影像无头 Core 侧车）解耦装配。

`live` 的运行时定时推进有效工作区的业务时钟，`sandbox` 由显式推进触发。到期扫描以工作区和 Epoch 为范围，在提交后按页调度幂等的单项处理。[真实时钟定时推进与到期工作调度](../decisions/implemented/architecture/2026-12-09-business-clock-pump-and-due-work-scheduler.md)

模块依赖方向由 AST 静态门禁强制守卫：模块间只能导入目标模块的 `index.ts` 与 `ports.ts`；`modules/*/domain/` 禁止导入 Hono、React、SQLite/Drizzle 驱动或环境变量；SQL 扫描拒绝跨模块访问非己有表，**54 条**跨模块 SQLite 外键棘轮（`LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST`）、清零后的跨世界导入门禁（`LEGACY_WORLD_IMPORT_ALLOWLIST = 0`）、`module.ts` `worlds` 与 `CLINMESH_MODULE_CATALOG` 一致性、同事务钩子跨层方向／同层无环规则、前后端插件物理隔离门禁（核心与业务模块禁止静态导入 9 个可选插件，前端 `shell/` 与 `features/` 禁止导入 `plugins/` 及 `openseadragon`/`@open-artifact/*`）、禁止核心与业务模块导入 HL7 v2／SOAP／HL7 v3／CDA／FHIR R4 转换依赖、双向隔离 `apps/server/src/adapters/**` 参考适配器，以及禁止生产源码引用 `apps/server/benchmarks/**`、`apps/docs/**` 与 `scripts/dev/**` 均纳入 `pnpm verify:boundaries`（生产构建产物进一步由 `pnpm verify:prod-artifacts` 扫描）；全部 11 个院内集成窄端口类型与契约定义于 `@clinmesh/contracts/narrow-ports`，Token 统一注册于内核 [capability-ports.ts](../../apps/server/src/kernel/capability-ports.ts)（各实现方模块在 `ModuleHost` `link()` 仅注册自身实际实现的 `internal` 提供方，`external-clinical-write` 与 `patient-channel` 等未绑定端口由 `ModuleHost` 在 `link()` 后统一补齐契约级 `unconnected` 默认提供方，外部参考适配器经切片重载 `externalPorts` 优先注入，零跨模块兜底）；`@clinmesh/data-foundation` 零依赖 Mirage、Hono 或 React；前端 `apps/web/src/features/*`、`plugins/*` 与共享包约束见[前端架构](frontend-architecture.md)。

## 领域边界

| 领域 | 主要职责 | 权威模型 | 当前状态 |
| --- | --- | --- | --- |
| Identity & Access（`identity`） | Web 用户、请求级执业岗位、照护团队与访问裁决、职工账号发放与 24h 一次性哈希激活、`ActorContext.actorKind` 与 4 个已落库系统主体（`actor-system-background` 与三医技系统主体）、Workspace Membership、Agent Client/Grant、非对称诊间单点拉起与防重放 | 关系表 + Better Auth + `launch_ticket_jti` | 已实现 |
| Data Governance & Assembly（`data-governance` / `@clinmesh/data-foundation` / 可选 `remote-distribution`、`lakehouse`） | 统一 Data Catalog SQLite、Asset/Contract/Pack 契约、可选插件离仓分发与湖仓、Runtime Assembly Profile v2、11 端口＋8 插件＋8 部署策略＋拉起签名能力矩阵、服务端加密凭据存储、接入评估清单与白名单只读探测及受管重启回退 | Catalog SQLite + 可选 DuckLake / BlobStore + `.data/runtime-assembly.json` + `.data/server-credentials.enc.json` + `.data/integration-assessment.json` | 已实现 |
| Workspace & Simulation（`case-simulation`，仅 `sandbox`） | 来源中性 `Case Source -> Golden Case / Case Pack -> Case Run`、隔离、虚拟时钟编排（底层时钟状态由内核 `BusinessClock` 持有）、Case Truth、Persona、Investigation Snapshot、Action Trace 与 Epoch 重放 | 领域表 + 私有 Case Store | 已实现 |
| Organization & Catalog（`hospital-catalog`） | 声明式 `Hospital Configuration Pack`（`cn-renhe-general`）、Epoch 版本冻结、科室/病区/诊室/床位/目录、`ReferenceProviderPort` 与 `hospital_concept_mapping` 术语映射审核工作流 | FHIR native + 床位互斥表 + 术语映射表 + Reference/Guideline SQLite | 已实现 |
| Clinical Evidence & Disease Packs（`clinical-evidence`） | 临床事实总账（含患者级主体）、外院核实、专病包注册／离线考卷门禁、本地批次摄取与跨系统认人隔离区、`external_report_receipt` 不可覆盖线性修订链与 `clinical_finding_link` 跨期病灶定锚 | 领域权威表 + FHIR R5（`DiagnosticReport` / `Observation` / `DocumentReference`） | 已实现 |
| 预问诊（`previsit`） | [任务创建、原话与交接](outpatient-workflows.md#诊前补充病史)，按版本引用就诊事实 | `previsit_task` | 已实现 |
| Patient & Visit（`outpatient` / `inpatient`） | 患者标识、门诊持久挂号与免挂号费直入接诊（`outpatient.case.direct-intake`）、住院登记入科、转床转科、候诊与岗位工作队列 | Patient/Encounter/Task 为 FHIR native；挂号与住院聚合为 domain native | 已实现 |
| Clinical Ordering & Execution（`outpatient` / `inpatient` / `pharmacy` / `diagnostics`） | 门诊诊断/检查/处方、住院诊断/长期与临时医嘱/护士校对与给药、手术计划与同台 PCI 耗材核实（含收费门禁策略解耦与术前耗材中性路由） | FHIR native + Task + domain native 聚合 | 已实现 |
| Clinical Results & EMR（`diagnostics` / `outpatient` / `inpatient`） | 生命体征、标本、检验/功能检查/放射/病理报告（自有后台处理器）、已阅与更正；病历草稿、签署修订与住院病案归档 | 正式临床资源与签署件为 FHIR native；草稿与病案归档快照为 domain native | 已实现 |
| Charging, Payment, Insurance & DRG（`billing` / 可选插件 `drg-cn`） | Account/ChargeItem、合并与分次收款、原款退款、财务更正、患者合成医保待遇、CHS-DRG 预分组与医保办模拟核定 | Account/ChargeItem 为 FHIR native；收退款、医保待遇与 DRG 为 domain native | 已实现（合成模拟） |
| Clinical Decision Support（`cds`） | 确定性临床风险算子、医嘱组套预筛、双层事中质控、临床提示卡、门诊后台诊疗建议（通用层与专病层，见[门诊右栏诊疗建议](../DESIGN.md#门诊右栏诊疗建议)与[建议生成决策](../decisions/implemented/architecture/2026-12-18-outpatient-advice.md)）与离线指南全文检索（单向依赖 `clinical-evidence`） | 纯函数 + 只读端口 + 提示卡与 `outpatient_advice_run` / `outpatient_advice_revision` 表 + Guideline SQLite | 已实现 |
| Inventory（`pharmacy`） | 门诊与住院发药批次扣减及不可变库存移动（不含调拨、盘点与追溯码） | domain native + InventoryItem 投影 | 最小子集已实现 |
| Integration, Observability, Agent & Optional Plugins（`kernel` / `agent-runtime` / 可选 `voice` / `fhir-interop` / `collaboration-canvas` / `imaging-viewer` / `agent-mirage`） | 11 窄端口契约与内核入站可靠性管线、OpenTelemetry 埋点与独立 `/metrics` 监听、持久 outbox；`audit_log`/AuditEvent/Provenance；内置 `pi-durable` 助手与 UI 桥接、可选百炼语音代理、按切片裁剪的 FHIR 只读面、可选协作画布与阅片器插件、可选 Mirage VFS/虚拟 CLI、CLI 与运行时 Skills | domain native + FHIR 投影 + 应用层 adapter + 独立非权威入站表 | 已实现 |

<a id="15-首期实现状态"></a>

## 当前实现状态

### 运行、端口与协议

- Node.js Hono 主业务进程默认监听 `51868`，Web 开发热更新使用 `51888`，独立 Prometheus `/metrics` 监听器默认绑定本机回环 `127.0.0.1:9464`（主端口请求 `/metrics*` 返回 `404`），以单实例进程及本地 SQLite 文件运行。
- Better Auth 禁止公开注册：`sandbox` 模式启动时凭 `CLINMESH_DEMO_PASSWORD` 幂等 seed 十一个合成演示账户（与 `roleCodeSchema` 的 11 个岗位一一对应；在 `sandbox × full-hospital` 默认演示配置 `m1-outpatient` 下，随访护士 `followup-nurse` 以及住院相关岗位 `inpatient-doctor`、`ward-nurse`、`medical-records`、`medical-insurance` 关闭，切换至 `CLINMESH_DEMO_PROFILE=full-hospital` 后开放）；`live` 模式禁止 `CLINMESH_DEMO_PASSWORD` 与任何演示种子，须先经 `pnpm --filter @clinmesh/server live:init` 原子建库并创建首位管理员，再由管理员创建职工账号下发 24 小时一次性激活码或通过非对称签名的诊间拉起（`POST /api/his/v1/launch/context-exchange`）接入；人类请求实时重验 Membership、Practitioner Role 与活动 Workspace/Epoch，Agent CLI 请求实时重验短期单岗位 Capability Grant（原始 token 不落库）。
- 启用 `fhir-interop` 时 `/fhir/R5/metadata` 仅声明当前装配切片实际开放的 R5 `5.0.0` 资源（`full-hospital` 29 类、`specialist-lite` 13 类、P-01 10 类、P-02 7 类、P-03 不含门诊 7 类／含门诊 13 类、`previsit-only` 6 类；`Composition` 仅暴露已签署版本，`specialist-lite` 隐藏内部 `Task`/`Account`）、`read`/`vread`/`history-instance` 和白名单 `search-type`；关闭 `fhir-interop` 时统一返回 `503 MODULE_DISABLED`；详见 [FHIR 与 Command 合同](fhir-and-commands.md#52-只声明真实能力)。
- `clinmesh` CLI 从 `hisOperationCatalog` 生成全部业务命令（覆盖 `query` / `draft` / `preview` / `propose` / `command`）和五个只读 FHIR 操作，按当前世界与启用模块同步收缩操作面，支持离线目录发现、schema 检视、human profile、Agent Grant、本地三步预检和 Command receipt 恢复；`apps/cli/skills/` 下的十个 `clinmesh-*` 运行时 Skills 与真实 Catalog 保持漂移受测。

### 业务与前端覆盖

- **门诊闭环**：默认演示配置 `m1-outpatient` 下，门诊医生在工作台点击“选择黄金案例”发起两例冠心病评估演练之一（自动交接并默认人类预问诊与 AI 患者，见[仿真、病例与素材](simulation.md#103-场景定义)）；完整医院路径（`CLINMESH_DEMO_PROFILE=full-hospital`）另支持管理员准备固定 PCI 或心肾专病 `Authored Case Pack` 及病理会诊。全流程经挂号、分诊、文字／语音自由问诊、12 字段首版病历正式电子签名与主诊断确认前置开单门禁、独立检验／无像素心电心超／胸片与胸部 CT／乳腺切片病理会诊（`m1-outpatient` 关闭）开立与预付费放行、报告已阅与复核／更正、本院药房或外延处方（及无需用药结论／未调剂撤回）、签后病历线性修订、七项门禁完诊、合并或分次收退款与品规级合成医保待遇，最终在药房发药及取消检查退款责任结清后完成 Scenario Run。
- **住院闭环（需 `CLINMESH_DEMO_PROFILE=full-hospital`）**：支持门诊住院证转收与直接入院、护士接诊分床与转床互换、住院主次诊断与入院病情、长临／PRN 医嘱与集中校对停嘱、按采血管合管送检、住院药房集中发药与护士实测给药／宣教、连续阅片已阅、三方转科、六要素手术通知单与结构化知情同意、同台冠脉造影转 PCI、台内基数用药与术中专科护理联动、耗材预留与净差额核实、出院医嘱与出区召回、首次冻结结算与医保待遇、清床、病案首页提交审核归档、CHS-DRG 3.0 条件分组推演、医保办模拟核定及结算／归档后关联财务与医保更正。
- **Web 多空间工作台、独立患者端、模块插件、部署策略与内置临床助手**：十一个岗位工作台收敛为共享 `shell/`、13 个按域对齐的 `features/*` 与 4 个按需懒加载可删 `plugins/*`（`collaboration-canvas`、`remote-distribution`、`imaging-viewer`、`lakehouse`），并与独立 React 19 患者端 `apps/patient-h5`（预问诊、结果查看、随访，后两者在 `m1-outpatient` 下关闭）共用 `@clinmesh/ui` 与 `@clinmesh/openui` 生成式界面包；默认 `m1-outpatient` 下自动隐藏或拦截随访护士与住院相关入口。工作台提供左侧多空间 `AppRail`（临床工作台、全屏聊天、个人智能体、随 `lakehouse` 插件显隐的临床科研、设置中心；生产构建彻底剥离组件目录与工具调用反思）、全局 `Ctrl+K` 命令面板、6 套内置外观主题与零 JS 本地主题包；设置中心提供 `modulesAndPacks`（23 模块拓扑开关、8 项部署策略高危审计设置、只读能力矩阵、受管安全重启与回滚告警、数据包热切换）、职工账号与一次性激活码管理（`/activate#code=...`）、服务端加密模型／语音凭据设置（浏览器零密钥存储），以及启用 `remote-distribution` 插件后的 `artifactRemotes`；内置右侧 `pi-durable` 临床助手（工具与能力按启用模块与世界模式实时收缩，调用与 BYOK 统一计入模型用量账本；工作台轻高亮辅助操作目标）、百炼或院内实时语音交互（云与浏览器出口受 `cloud-and-browser-voice` 策略约束）及可选 `@clinmesh/agent-mirage` 只读 VFS 探索。

## 跨领域架构保证与风险缓解

| 关键风险 | 架构保证与缓解机制 |
| --- | --- |
| 把“支持 FHIR”泛化为全量通用服务器或双向写 | 注册表唯一声明 `owner_kind`、交互与 SearchParameter 白名单；`domain-projection` 只读，未知搜索参数返回 `400 OperationOutcome` |
| SQLite 单 writer 锁竞争或跨世代串扰 | 同步 Command 采用小于 1 秒的短 `BEGIN IMMEDIATE` 事务（外部网络与人工审批全部留在事务外）；所有运行表主键、外键、Search 索引与分页游标均绑定 `workspace_id + epoch` |
| 客户端超时、重试或崩溃造成重复扣费/开单/发药 | 全部写 Command 强制幂等键与 expected version（或冻结预览 token）；未知结果先查原 Command receipt 或原支付/退款尝试，禁止盲目换键重发 |
| 进程重启或错用备份导致状态回退与重号 | 持久 outbox 租约恢复异步事件；数据库 CLI 校验 schema、外键、完整性与 canonical state hash，受控恢复强制合并最新发行权威的按日门诊号高水位（见[存储与事务](storage.md#database-operations)） |
| 临床助手越权、误改医生手改字段或未经确认提交高危动作 | 硬黑名单禁止 `auth.*`、`agent.*`、`[data-agent-hidden]` 与 `[data-agent-secret]`；助手仅可查询、只读预检与提议，页面责任控件禁止代操作，临床签批由医生本人完成 |
| 模型或语音服务不可用影响医院核心读写 | 普通 HIS 读写、专病病例包、确定性评分、组套预筛与双层质控均不依赖外部模型；未配置百炼密钥时语音自动降级为浏览器 Web Speech API |
