# Agent Note: ClinMesh 统一数据底座、数据治理湖仓、黄金病例体系与离仓分发架构

Status: implemented

## Problem

> 注：本记录第 2 节关于暂未实施运行期数据外发拦截，以及第 4 节关于远端分发常驻 `data-governance` 核心的表述，已由[可选插件迁出（协作画布／远端分发／影像阅片器）、临床科研并入湖仓、可删性与预设默认状态统一](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)与[8 项部署策略、服务端加密凭据存储与能力矩阵扩展](2026-12-08-deployment-policy-and-encrypted-credentials.md)部分更新：远端分发（`/api/data/v1/remotes*`）已迁出为 L2 可选插件 `remote-distribution`，前端临床科研空间并入 `lakehouse` 可选插件，且院外大模型、远端分发推拉、本机文件导出等 8 项外发出口均已纳入运行时 `deploymentPolicy` 统一管控（`live` 默认全关）。本记录确立的四类存储隔离、两区合规红线、`Epoch` 版本冻结与来源中性三阶段黄金病例边界继续有效。

在引入独立数据底座之前，ClinMesh 的数据资产与仿真病例管理存在五类结构性瓶颈，制约外部临床数据接入、黄金病例建设与医院配置扩展：

1. **多套资产割裂、锁文件散落**：Operational SQLite、Reference SQLite、Guideline SQLite、DRG 离线资料与规则、放射与病理素材清单以及硬编码在 TypeScript 中的合成医院目录（含数千行心血管耗材配置）散落在仓库根目录与服务端源码中，缺少统一资产目录、统一契约与血缘追踪。
2. **动态合成管线已退役但遗留路径未清理**：服务端早期已停用动态 Synthea 生成器并转向“导入去标识真实病例与开源数据集制作 **Golden Case**”，但运行期仍残留 `UnavailableScenarioGenerationProvider` 与 `scenario_generation_job` 轮询重入队列，且[数据架构与素材边界](../../../DATA.md)仍停留在旧的“全合成 + 两项像素窄例外”二元规则。
3. **参考标准目录与本院配置强耦合**：医院启用药品、服务、耗材与政策硬编码在服务端业务代码中，难以与外部参考标准包（`cn-health` 及未来跨国参考包）解耦，也缺乏升级时对历史 `Epoch` 事实的冻结保护。
4. **缺少大体积数据集与黄金病例的离仓存储与分发机制**：科研 Parquet 数据集、DuckLake 快照、多模态素材与完整 **Case Pack** 不能提交进 Git，此前缺少统一的本机、S3 兼容对象存储（R2 / RustFS / MinIO / S3）、Hugging Face Hub 与只读 HTTPS 分发能力。
5. **Agent 多源只读探索与业务写边界需收口**：多源数据目录、参考库、指南与湖仓表需要一种高效率的只读探索投影，同时必须硬隔离 **Case Truth** 并确保全部业务写入仍严格经过单一 `OperationClient` / `CommandExecutor` 网关，不能成为底层强依赖或旁路写通道。

## Decision

建立独立于具体 Agent 运行时与 HIS 服务端的 **`@clinmesh/data-foundation`** 统一数据底座，结合四上下文领域模型（见[领域词表上下文地图](../../../../GLOSSARY-MAP.md)与[数据资产与治理域词汇表](../../../glossaries/data-governance/GLOSSARY.md)），落地四类物理存储隔离、两区合规红线、医院配置包与 `Epoch` 版本冻结、来源中性三阶段黄金病例体系、离仓便携包分发以及可选 `@clinmesh/agent-mirage` 只读探索适配层（整体模块边界见[模块化单体与双轨包加载决策](2026-12-01-modular-monolith-boundaries-and-package-loading.md)）。

### 1. 四类物理存储隔离拓扑（`.data/` 下零强制常驻中间件）

1. **Operational SQLite（`.data/clinmesh.sqlite`）**：独占 HIS 事务事实、FHIR R5、`Workspace`/`Epoch` 与 `pi-durable` 会话，绝不被批量分析或 ETL 覆写（详见[存储与事务](../../../architecture/storage.md)）。
2. **Data Catalog SQLite（`.data/clinmesh-catalog.sqlite`）**：由 `@clinmesh/data-foundation/catalog` 维护统一 **Data Catalog**，登记 **Asset Manifest** 版本、**Data Contract**、质量校验运行记录、上下游 **Data Lineage** 及激活作用域，将 Operational 元数据、Reference SQLite、Guideline SQLite、DRG 资料与规则、放射/病理清单、医院配置包与病例包统一纳管。
3. **Clinical Lakehouse（`.data/lake/` + DuckLake Parquet，按需可选）**：基于可选依赖 `@duckdb/node-api` 与 `lakehouse` 可选模块按需懒加载，提供 Medallion `Silver`/`Gold` 分析宽表、SQL on FHIR v2 投影物化与 Parquet 快照查询；核心 HIS 启动不强依赖原生分析扩展，未启用时 `/api/data/v1/lakehouse/*` 返回 `503 MODULE_DISABLED`。
4. **Blob Store（`BlobStorePort`）**：本地默认 `.data/blobs/`，同一抽象同步支持 S3 兼容对象存储（Cloudflare R2、RustFS、MinIO、AWS S3，SigV4 签名），承载不可变 `Bronze` 原始文件、规范帧、瓦片、FHIR NDJSON 与离仓包载荷。

### 2. 统一数据契约、两区合规红线与仓内 `data/` 收敛

- **Zod 原生契约与标准导出**：`@clinmesh/data-foundation/schemas` 定义 `clinmesh.asset.v1`（**Asset Manifest**）、`clinmesh.contract.v1`（**Data Contract**）与 `clinmesh.pack.v1`（便携包），内置医学编码体系、**Data Classification**（`synthetic` / `public-deidentified` / `controlled-deidentified` / `reference-licensed`）、许可再分发权与 **De-identification Attestation** 必填字段，并支持导出为 Frictionless Data Package 与 ODCS 3.2。
- **仓内单一受控目录 `data/`**：根目录收敛为单一 `data/` 目录（`data/manifests/`、`data/hospital-packs/`、`data/imaging/`、`data/pathology/`、`data/recipes/`、`data/view-definitions/`），原散落锁文件与素材清单统一归位，并由 `apps/docs/public-manifest.ts` 的 `FORBIDDEN_PUBLIC_PREFIXES` 与 `verify-docs-dist` 阻断进入公开文档门户。
- **两区数据合规红线（Zone 1 / Zone 2，见[数据架构与素材边界](../../../DATA.md)）**：
  - **Zone 1（Git 仓库与公开文档门户）**：永久严禁真实患者病例、原始第三方数据集、不可再分发参考目录与 **Case Truth**；仅存声明式 Manifest、契约、医院配置包、SQL on FHIR `ViewDefinition`、摄取配方、公开素材清单与小规模纯合成/CC0 夹具。
  - **Zone 2（本机 `.data/` 与受控导入资产）**：允许本机导入授权开源数据集与已完成去标识化的真实病例，入库前强制通过 **Data Classification**、许可再分发权与 **De-identification Attestation** 校验；未脱敏原始 PHI 与真实生产医院/医保/支付凭证全境永久禁止。
  - **显式边界声明**：运行期第三方云端 LLM API 外发硬拦截（Zone 3 `llmEgressPolicy` 网关阻断）在本期**有意不实施**，仅在 Manifest 保留资产分类与许可元数据，待后续真实临床或受控多租户场景按需评估。

### 3. 医院配置包解耦与 `Epoch` 版本冻结不变量

- 临床仿真医院的组织、科室/床位、药品/检验/检查/手术/耗材目录、药品说明书、价目与默认配置已抽离为声明式 **Hospital Configuration Pack**（`data/hospital-packs/cn-renhe-general/`），经 `hospital-catalog` 模块的 `HospitalPackService` 编译装配并通过 `ReferenceProviderPort` 对接外部参考标准包（兼容 `cn-health` 与未来多地域参考包）。
- **Epoch Version Freeze 不变量**：每个 `Epoch` 初始化时在独立作用域 `epoch:<workspaceId>:<epoch>` 不可变绑定当前激活的 **Hospital Configuration Pack** 与 **Reference Data Package** 版本；在工作区级别切换或升级配置包支持免重启热生效，但仅作用于**新创建的 `Epoch`**，绝不回溯改写历史或进行中 `Epoch` 的临床与费用快照。

### 4. 来源中性三阶段黄金病例、SQL on FHIR v2、离仓分发与外部配方协议

- **三阶段病例模型与旧合成队列退役**：在 `case-simulation` 模块中落地来源中性的 `Case Source -> Golden Case / Case Pack -> Case Run` 编译与物化管线（`GoldenCaseCompiler` 与 `CasePackMaterializerService`），支持 `origin: 'deidentified-real' | 'open-dataset' | 'authored-synthetic'` 与独立只读外部病历命名空间（永不伪装成本院签署/执行记录）；`UnavailableScenarioGenerationProvider` 与运行期 `scenario_generation_job` 自动轮询/启动重入队列已彻底退役（保留历史表结构兼容既有迁移，详见[仿真、病例与素材](../../../architecture/simulation.md)）。
- **纯 TypeScript 端到端治理管线与 SQL on FHIR v2**：`@clinmesh/data-foundation/fhir-pipeline` 与 `@clinmesh/data-foundation/sql-on-fhir` 以纯 TypeScript + 可选嵌入式 `@duckdb/node-api` 完成 `Bronze` 原始 FHIR R4 包登记 → `FHIR R4->R5` 映射与 **Data Contract** 校验 → `Silver` 规范化 **Case Source** 与 `data/view-definitions/*.view.json`（4 份 SQL on FHIR v2 视图定义）投影 → `Gold` 打包可运行 **Case Pack** 并启动本院 **Case Run** 闭环。
- **可选外部 Recipe Runner 协议**：`@clinmesh/data-foundation/recipe-runner` 定义标准化 CLI 配方协议（`data/recipes/`），将 Python 生态工具（如 `.xpt`/DICOM/文档解析）收敛为可选外部 Runner，产物经同一 Manifest 与契约校验入库，保持核心 HIS 零 Python 前置依赖。
- **离仓便携包（`clinmesh.pack.v1`）与 `Artifact Remote` 推送/拉取**：数据集与 **Case Pack** 统一打包为带 `manifest.json` 与 SHA-256 `checksums.json` 的不可变便携包（大体积影像/病理像素按内容哈希引用独立对象，不重复拷贝）。通过 `ArtifactDistributionPort`、设置页 `artifactRemotes` 与 `clinmesh data` CLI 完整支持四类远端：`local://`（本机/内网 NAS）、`s3://`（R2 / RustFS / MinIO / AWS S3）、`hf://`（Hugging Face Hub 公开与私有 Dataset 仓库）与只读 `https://`（GitHub Releases）。凭据仅存本机受保护密钥库/环境变量，绝不写入 Git 或 Manifest；执行 `push` 时触发 **fail-closed 可见性守卫**，默认阻断将 `deidentified-real`、`controlled-deidentified` 或不可再分发资产推送至公开桶或公开仓库。

### 5. 可选 `@clinmesh/agent-mirage` 探索投影与写边界

- `@clinmesh/data-foundation` 与 Mirage 保持**零依赖**（由 AST 边界门禁强制守卫）。
- 可选包 `@clinmesh/agent-mirage`（基于 `@struktoai/mirage-core`、`@struktoai/mirage-node`、`@struktoai/mirage-pi-durable`）与服务端 L4 可选模块 `agent-mirage` 仅在配置启用时通过 `ModuleHost` 懒加载（禁用时 `/api/agent/mirage/*` 返回 `503 MODULE_DISABLED`），核心 HIS 零启动强依赖。
- **6 个只读 VFS 挂载点与真值硬隐藏**：将受权数据投影为 `/data/catalog`、`/data/reference`、`/data/guidelines`、`/data/lakehouse`、`/data/cases` 与 `/clinical/read-view` 六个只读虚拟挂载点；通过 Mirage `SessionProfile` 的大小写不敏感 `hide` 策略与字段递归剥离双层防线硬隐藏所有 **Case Truth**、`Hidden Fact`、原始来源快照与密钥路径（`ls`/`find`/`grep` 静默排除不可见，直接 `cat`/`stat`/`ws.vfs.read` 返回 `ENOENT` 或策略拒绝），全部 POSIX 文件写操作（`write`/`unlink`/`mkdir`/`rmdir` 等）与出站网络命令（`curl`/`wget`）均被直接拒绝。
- **单一写入网关**：虚拟 `clinmesh` CLI 将所有业务写意图严格路由回 `OperationClient -> CommandExecutor / hisOperationCatalog`（保留受信身份上下文、确定性幂等键、乐观锁与高危审批语义，详见[Agent 接入与能力边界](../../../architecture/agent-integration.md)），绝不经 VFS 旁路写库。

## Alternatives considered

- **维持旧“全合成数据 + 两项像素窄例外”规则**：与导入去标识真实病例及开放临床数据集制作 **Golden Case** 的演进需求直接冲突。
- **使用 Git LFS 直接在代码仓托管大体积数据集与黄金病例**：受配额、仓库体积与私有医院病例隔离限制，无法承载多 GB 科研 Parquet/多模态资产及内网/私有桶灵活分发。
- **将 Mirage 作为 L1 底层强依赖并允许通过 VFS 写文件更新 HIS**：POSIX 文件写语义无法承载带乐观锁、幂等回执与临床质控门禁的事务写 Command，且会反向绑死非 Agent 场景的数据访问。
- **强制全面采用 Python 作为唯一数据治理引擎**：破坏单 Node.js 进程轻量启动目标；将 Python 收敛为可选外部 Recipe Runner 更符合轻量单体原则。
- **一期即落地 Zone 3 模型外发硬拦截（`llmEgressPolicy`）**：优先建牢 Zone 1/Zone 2 资产分类、脱敏声明与离仓可见性守卫，避免过早引入跨 Provider 拦截复杂度。

## Consequences

- **统一治理与可审计离仓协作**：7 类既有资产与外部导入数据集全部纳入 `Data Catalog SQLite` 统一管理与血缘追踪；**Case Pack** 与科研宽表可经设置页或 `clinmesh data` CLI 在 Local、S3/R2、Hugging Face Hub 与 HTTPS 间带校验和与可见性守卫安全流转。
- **历史实验可复现且零回归**：声明式 `Hospital Configuration Pack` 配合 `Epoch Version Freeze` 保证目录或参考库升级只影响新 `Epoch`，不破坏历史临床/费用记录与既有迁移兼容性；可选 `lakehouse` 与 `agent-mirage` 默认解耦，保障核心 HIS 轻量启动。
- **明确后续演进边界**：LLM Wiki、临床知识图谱、LanceDB 多模态 AI 检索、可视化 Data Studio 工作台及 NHANES `.xpt` Python Recipe 切片保留在[演进路线图](../../../ROADMAP.md)的二期规划中，与一期已交付基线清晰分层。
