# Agent Note: ClinMesh 统一数据底座、数据治理湖仓、黄金病例体系与离仓分发架构

Status: proposed

## Problem

当前 `main` 分支的数据管理存在五类结构性瓶颈，制约外部临床数据接入、黄金病例建设与跨地域医院配置扩展：

1. **七套资产各自为政、锁文件散落**：Operational SQLite（143 个迁移）、Reference SQLite（根 [reference-data.lock.json](../../../../data/manifests/reference-data.lock.json) + `cn-health@0.5.2`）、Guideline SQLite（[guideline-release.lock.json](../../../../data/manifests/guideline-release.lock.json)）、DRG 离线包与编译规则、根 `imaging-assets/`、根 `pathology-assets/` 以及硬编码在 `apps/server/src/application/scenario-data/` 的仁和医院基线（含 6,112 行 [cardiovascular-materials.json](../../../../apps/server/src/application/scenario-data/cardiovascular-materials.json)）缺少统一资产目录、统一契约与血缘追踪。
2. **动态合成管线已退役但遗留模型与合规红线未同步更新**：[runtime.ts](../../../../apps/server/src/runtime.ts) 已停用动态 Synthea 生成器，产品已转向“导入去标识真实病例与开源数据集制作 **Golden Case**”；但代码中仍残留 `compileSyntheaIndexCase` 编译路径、`scenario_generation_job` 队列与 `Synthetic-*` 命名，且 [DATA.md](../../../DATA.md) 仍停留在“全合成数据 + 影像/病理两项窄例外”的旧二元规则。
3. **参考目录与医院配置强耦合**：医院启用药品、服务、耗材与政策硬编码在 TypeScript 中，尚未与外部参考标准包（`cn-health` → 未来全球化 `health-reference-data`）解耦。
4. **缺少大体积数据集与黄金病例的离仓存储与分发机制**：制作完成的科研 Parquet 数据集、DuckLake 快照、多模态素材以及完整 **Case Pack** 远超 GitHub 仓库承载上限，既不能提交进 Git，也缺少统一的本机、S3 兼容对象存储（如 Cloudflare R2 / RustFS）与 Hugging Face Hub 上传拉取能力。
5. **Agent 多源数据探索与业务写入边界需明确收口**：在延续[后端操作面提案](2026-11-28-backend-operation-projections-and-progressive-guidance.md)“所有业务写操作经单一网关”的基础上，需要明确 Mirage VFS 在数据治理与科研探索场景下的可选定位，防止其沦为底层强依赖或旁路写通道。

## Proposal

建立独立于具体 Agent 运行时的 **`@clinmesh/data-foundation`** 底座，结合四上下文领域模型（见[领域词表上下文地图](../../../../GLOSSARY-MAP.md)与[数据资产与治理域词汇表](../../../glossaries/data-governance/GLOSSARY.md)），完整定型 **Data Foundation + 参考/医院解耦 + Medallion/Lakehouse 与黄金病例治理**，并在一期交付底座、解耦与首个纯 TypeScript 端到端数据治理纵向切片（LLM Wiki、知识图谱、LanceDB 多模态 AI 引擎与 Data Studio 工作台留作下游扩展阶段）。

### 1. 四类物理存储隔离拓扑（`.data/` 下零强制常驻中间件）

1. **Operational SQLite（`.data/clinmesh.sqlite`）**：独占 HIS 事务事实、FHIR R5、`Workspace`/`Epoch` 与 `pi-durable` 会话，绝不被批量分析或 ETL 覆写。
2. **Data Catalog SQLite（`.data/clinmesh-catalog.sqlite`）**：承载统一 **Data Catalog**、**Asset Manifest** 版本、**Data Contract**、摄取与质量校验记录、**Data Lineage** 及许可/脱敏元数据，将现有 7 类割裂资产与未来外部数据集统一纳管。
3. **Clinical Lakehouse（`.data/lake/catalog.ducklake.sqlite` + Parquet，按需可选）**：基于嵌入式 `@duckdb/node-api` + DuckLake 管理 Medallion `Silver`/`Gold` 分析宽表、专病队列与可时间回溯快照；Mini HIS 核心启动不强依赖它。
4. **Blob Store（`BlobStorePort`）**：本地默认 `.data/blobs/`，抽象接口同步支持 S3 兼容对象存储（Cloudflare R2、RustFS、MinIO、AWS S3），承载不可变 `Bronze` 原始文件、DICOM 规范帧、WSI 瓦片、指南原件、FHIR NDJSON 与导出包。

### 2. 统一数据契约、双仓参考边界与计算语言划分

- **Zod 原生契约（`clinmesh.asset.v1`）**：在 `@clinmesh/data-foundation` 中以 TypeScript + Zod 定义轻量 **Asset Manifest** 与 **Data Contract**，结构与核心字段对齐并支持导出为 Frictionless Data Package 与 ODCS 3.2，同时内置医学编码体系、**Data Classification**、许可/再分发权与 **De-identification Attestation** 扩展字段。
- **双仓参考标准边界**：参考标准数据的采集、清洗与发布留在外部独立仓库（现有 `cn-health` 向跨国 `health-reference-data` 演进），`clinmesh` 主仓只建设通用 `ReferenceProviderPort`、版本锁定与医院启用映射，兼容现有 `cn-health` 与未来国际参考包。
- **治理计算语言边界**：**TypeScript + 嵌入式 `@duckdb/node-api`（DuckLake）** 作为第一等核心治理执行引擎（覆盖 Catalog、契约验证、FHIR/JSON/CSV/Parquet 转换、SQL on FHIR 投影与质量校验，零 Python 前置）；**Python 仅作为可选外部 `Data Ingestion Recipe` Runner**，只在处理 Python 独占生态格式（如 SAS `.xpt`、`pydicom`/`OpenSlide`、`Docling`/`MinerU`、`PyDI`）时按标准 CLI 契约调用，产物按同一 Manifest 写回并由 Catalog 校验纳管。

### 3. 医院配置包一期解耦与跨版本冻结不变量

- 将仁和合成医院的组织、科室/床位、药品/检验/检查/手术/耗材目录、价目、政策参数与 `enabledModules` 抽离为声明式 **Hospital Configuration Pack**（`cn-renhe-general`），通过版本引用对接 **Reference Data Package**；Schema 预留 `locale`、`currency`、`clinicalRecordTemplate` 以支撑后续全球化多地域医院包，一期不重写既有中文 12 字段临床界面以保证临床测试零回归。
- **跨 `Epoch` 冻结不变量**：**Hospital Configuration Pack** 与 **Reference Data Package** 版本在 `Epoch` 创建时绑定（业务写入冻结编码、名称与价格快照）；升级或切换配置包仅对**新 `Epoch`** 生效，绝不回溯改写历史 `Epoch` 的临床与费用记录。

### 4. 仓内单一受控目录 `data/` 与两区数据合规红线

- **仓库根目录收敛**：设立单一受控目录 `data/`（`data/{manifests,hospital-packs,bundles,contracts,view-definitions,recipes,imaging,pathology}/`），逐步收口现有散落于根目录的 `reference-data.lock.json`、`imaging-assets/`、`pathology-assets/` 及 `apps/server/reference-data/`，并同步更新 [docs/AGENTS.md](../../../AGENTS.md)、[verify-docs.ts](../../../../scripts/verify/verify-docs.ts) 与 [public-manifest.ts](../../../../apps/docs/public-manifest.ts)（二进制大文件与原始数据集继续严格留在 `.gitignore` 的 `.data/`）。
- **两区数据合规红线（升级 [DATA.md](../../../DATA.md) 旧二元规则）**：
  - **Zone 1（Git 仓库与公开文档门户）**：永久零真实病例、零原始第三方数据集、零不可再分发参考数据、零 **Case Truth**；仓库只存 Schema、Manifest、配方、医院配置与极小规模纯合成或 CC0 CI 夹具。
  - **Zone 2（本机 `.data/` 与受控导入资产）**：允许本机导入授权开源数据集与已完成去标识化的真实病例，入库前必须通过强制 **Data Classification**（`synthetic` / `public-deidentified` / `controlled-deidentified` / `reference-licensed`）、许可再分发权与 **De-identification Attestation** 校验；**未脱敏原始 PHI 与真实生产医院凭证仍全境永久禁止**。（运行期第三方云端 LLM API 外发硬拦截暂不在本期实施，仅在 Manifest 保留来源与许可元数据。）

### 5. 来源中性三阶段病例模型、一期治理切片与离仓分发（S3/R2 + Hugging Face）

- **三阶段病例模型与外部病历只读不变量**：彻底退役 `Generation Batch` / `Synthetic-*` 主实体命名与遗留 Synthea 队列，收敛为 **Case Source**（只读不可变、带显式 `origin: 'deidentified-real' | 'open-dataset' | 'authored-synthetic'` 与独立来源命名空间，永不伪装成本院签署/执行记录）→ **Golden Case** / **Case Pack**（含只读 **External History**、分阶段私有 **Case Truth**、**Patient Persona**、可选媒体绑定与评测要点）→ **Case Run**（本地 `Workspace`/`Epoch` 物化运行）。
- **一期端到端治理纵向切片**：以纯 TypeScript + `@duckdb/node-api` 跑通公开 FHIR 临床数据集（`MIMIC-IV FHIR Demo 2.1.0` 或 `Synthea 100-Patient FHIR R4`）完整闭环：`Bronze` 原始包登记校验 → `FHIR R4→R5` 显式映射与 **Data Contract** 校验 → `Silver` 规范化 **Case Source** + SQL on FHIR `ViewDefinition` 投影入 DuckLake `Parquet` 快照 → `Gold` 精制打包可运行的 **Golden Case**（**Case Pack**）并启动本院 **Case Run** 闭环。（NHANES `.xpt` 作为二期切片验证可选 Python Recipe Runner。）
- **离仓便携包格式与可配置远端上传/拉取（`Artifact Remote`）**：
  - 制作完成的 **Dataset Package** 与 **Case Pack** 统一打包为不可变、内容寻址的 `clinmesh.pack.v1`（`manifest.json` + SHA-256 `checksums.json` + 结构化 FHIR NDJSON / Parquet / Case JSON；大体积影像/病理像素按内容哈希引用独立媒体对象，绝不在每个病例包中重复复制像素）。
  - 通过统一的 `ArtifactDistributionPort` / `BlobStorePort` 支持四类后端，并在**设置界面与 `clinmesh data pack push / pull` CLI 中原生支持配置、上传（push）与拉取（pull）**：
    1. **本机目录 / 局域网 NAS（`local://`）**：默认必选，承载本地制作与不离内网的去标识真实医院病例；
    2. **S3 兼容对象存储（`s3://`，如 Cloudflare R2、自托管 RustFS、MinIO、AWS S3）**：大体积 Parquet/DuckLake、多模态资产与团队私有包主力后端；
    3. **Hugging Face Hub（`hf://`，支持公开与私有 Dataset 仓库）**：供用户在设置页配置 Token 与 Repo 后直接上传/拉取制作好的数据集与 **Case Pack**；
    4. **GitHub Releases（只读 `https://`）**：兼容现有开源指南与离线参考包下载。
  - 远端凭据（S3 Access Key / HF Token）严格保存于本机运行期密钥/环境变量，绝不写入 Git；执行 `push` 时强制核对资产 **Data Classification** 与目标仓库/桶可见性，默认阻断将 `deidentified-real` 或 `controlled-deidentified` 资产误推至公开仓库或公开桶。

### 6. Mirage 可选探索投影边界

基于对 `strukto-ai/mirage`（`@struktoai/mirage-core` / `@struktoai/mirage-node` / `@struktoai/mirage-pi-durable`）的架构核验，本提案进一步细化并延续[后端操作面提案](2026-11-28-backend-operation-projections-and-progressive-guidance.md)的边界：**`@clinmesh/data-foundation` 与 Mirage 零耦合**；`@clinmesh/agent-mirage` 作为上层可选一等适配包，将 **Data Catalog**、参考目录、指南、科研湖仓表与 `Clinical Read View` 投影为只读 VFS（用 `hide` 策略硬隐藏 **Case Truth**），同时注册虚拟 `clinmesh` CLI 将全部业务写意图路由回 `OperationClient` → `CommandExecutor` / `hisOperationCatalog`，院内日常 `Clinician Assistant` 继续直连 `@ui-sdk/react` + `hisOperationCatalog`。

## Alternatives considered

- **维持“全合成数据 + 两项像素窄例外”规则**：与去标识真实病例导入和开放医学数据集制作 **Golden Case** 的产品演进直接冲突。
- **使用 Git LFS 直接在代码仓托管大体积数据集与黄金病例**：受 GitHub LFS 配额、体积与私有医院病例隔离限制，无法支撑多 GB 科研 Parquet/多模态资产与团队私有桶/Hugging Face 灵活分发。
- **把 Mirage 作为最底层 L1 强依赖并允许通过 VFS 文件写操作更新 HIS**：POSIX 文件写语义不适配带乐观锁、幂等回执与临床质控越权的事务写 Command，且会反向绑死非 Agent 场景的数据访问。
- **强制全面采用 Python（dlt/PyDI/DataChain）作为唯一数据治理引擎**：会破坏 ClinMesh 单 Node.js 进程轻量启动目标，将 Python 收敛为特定格式的可选外部 Recipe Runner 更符合轻量单体原则。
- **一期即在模型网关硬拦截 `llmEgressPolicy`（Zone 3）**：当前阶段优先先把 Zone 1/Zone 2 资产分类、脱敏声明与离仓权限建牢，避免过早引入跨 Provider 拦截复杂度，待后续真实临床部署或受控多用户场景按需启用。

## Acceptance criteria

- `@clinmesh/data-foundation` 落地 `clinmesh.asset.v1` Manifest/Contract Zod 校验、`clinmesh-catalog.sqlite` 注册表、`BlobStorePort`（Local + S3/R2）与 `ArtifactDistributionPort`（支持 Local、S3/R2 与 Hugging Face Hub 的 `push`/`pull`）。
- 现有 7 类资产（Operational 元数据、Reference SQLite、Guideline SQLite、DRG 离线包与规则、Imaging/Pathology 清单、仁和 `Hospital Configuration Pack` 与既有病例包）全部在统一 **Data Catalog** 登记可查且旧业务零回归。
- 仁和医院硬编码目录抽离为 `data/hospital-packs/cn-renhe-general/`，验证升级配置包仅影响新 `Epoch`、不改变历史 `Epoch` 快照。
- 首个纯 TypeScript FHIR 端到端纵向切片跑通 Bronze → Silver（`Case Source` + SQL on FHIR DuckLake 快照）→ Gold（`clinmesh.pack.v1` **Case Pack**），可经设置页或 CLI 完成向 S3/R2 与 Hugging Face Hub 的校验上传与跨环境无损拉取，并能在 ClinMesh 中启动 **Case Run** 且外部记录保持只读、**Case Truth** 零泄漏。
- 仓库 `data/` 目录收敛与两区数据合规门禁同步生效，遗留 Synthea 动态生成队列与 `Synthetic-*` 主实体模型完成退场清理。

## Risks

- **私有或受控病例误上传到公开远端**：在设置页与 CLI 的 `push` 流程中对 `deidentified-real` 与 `controlled-deidentified` 资产强制校验目标 Hugging Face 仓库或 S3 桶为私有配置并要求显式确认，同时阻断明文凭据进入 Manifest 或日志。
- **DuckLake 原生扩展在 Windows Node 下的打包与分发体积**：将 `@duckdb/node-api` 与 Lakehouse 能力封装在 `lakehouse` 可选模块边界之后，Mini HIS 默认启动不加载原生分析扩展。
- **公开文档门户与仓库清理联动**：迁入 `data/` 并调整 `imaging-assets/`、`pathology-assets/` 路径时，必须同步更新 `FORBIDDEN_PUBLIC_PREFIXES`、[verify-docs.ts](../../../../scripts/verify/verify-docs.ts) 与现有同步脚本，确保门户静态构建零泄露。
