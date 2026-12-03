# 数据资产与治理域（Data Assets & Governance）

本上下文定义 ClinMesh 的数据资产目录、数据契约、加工血缘、分层数据包、医院配置装配、外部病例来源、多模态素材与离仓分发语言。本词汇表不描述具体数据库引擎、云厂商或传输协议实现。

## 资产目录与治理契约

**Data Asset**:
纳入平台目录统一登记、具备明确 **Data Classification**、版本、许可边界与访问约束的托管数据单元。
_Avoid_: Raw file, database dump, dataset folder

**Asset Manifest**:
描述单个 **Data Asset** 身份、结构类别、版本、来源出处、完整性校验、许可条件与 **De-identification Attestation** 的机器可读元数据契约。
_Avoid_: Metadata JSON, lockfile, README

**Data Catalog**:
面向人类与智能体提供 **Data Asset** 注册、版本查询、契约检索、**Data Lineage** 追溯与可用状态发现的统一资产目录。
_Avoid_: File tree, database schema, storage bucket

**Data Contract**:
约束 **Data Asset** 字段结构、医学编码体系、质量规则与版本演进兼容性的声明式验证契约。
_Avoid_: Ad-hoc validator, table DDL, prose spec

**Data Lineage**:
记录派生 **Data Asset** 由哪些上游资产经由何种转换规则、代码版本与快照标识生成的血缘追踪链。它表达数据加工演进关系，不等同于临床业务责任 **Provenance** 或安全 **Audit Event**。
_Avoid_: Provenance, Audit Event, application log

**Data Ingestion Recipe**:
将外部异构临床、参考或科研数据源确定性转化为受 **Data Contract** 校验的标准化 **Data Asset** 的可复现摄取加工配方。它不同于面向临床智能体的操作指引 **Clinical Playbook**。
_Avoid_: Clinical Playbook, Data Playbook, ad-hoc script, seed

**Data Classification**:
界定 **Data Asset** 来源属性与合规边界的受控分级，区分纯合成数据、公开去标识数据、受控去标识数据与受许可参考标准，用于约束入仓、分发与使用范围。
_Avoid_: Sensitivity tag, file permission, encryption flag

**De-identification Attestation**:
随去标识临床或科研 **Data Asset** 一同登记的来源合规与去标识声明，证明该资产不含可直接识别自然人的原始受保护健康信息。
_Avoid_: Privacy policy, consent form, raw PHI waiver

## 分层数据包与医院装配

**Reference Data Release**:
一次不可变发布的规范化国家或国际医学术语、疾病、药品或检验参考目录数据及其来源清单。它是上游参考输入，不表示某所医院已经启用其中项目。
_Avoid_: Hospital Configuration Pack, live catalog, patient fact

**Reference Data Package**:
供医院配置或病例准备引用的版本固定 **Reference Data Release** 与审核映射集合，保留来源、地域、有效期与使用许可。它不是运行中的医院事实。
_Avoid_: Seed, live catalog, Scenario

**Hospital Configuration Pack**:
声明某所模拟医院组织架构、科室床位、岗位能力、业务政策、病历模板、启用功能模块及所选目录的组合配置包。它按版本引用 **Reference Data Package**，不内嵌全量外部参考库或患者病例。
_Avoid_: Hospital Baseline, Reference Data Release, Case Pack, seed

**Knowledge Package**:
经来源核验与版本锁定的医学指南、专题注册、术语关系或循证文献资料集合，独立于医院事务事实与病例真值管理。
_Avoid_: Unverified RAG dump, Guideline Topic, Clinical Document

**Dataset Package**:
经过标准化加工与 **Data Contract** 校验、按内容寻址打包的不可变分析或专病数据产品，可用于跨环境可复现分发与科研队列分析。它不同于面向临床助手展示的 **Assistant Artifact**。
_Avoid_: Assistant Artifact, operational backup, raw archive, Case Run

**Environment Bundle**:
通过声明式版本清单组合多个 **Hospital Configuration Pack**、**Reference Data Package**、**Knowledge Package**、**Case Pack**、**Dataset Package** 与 **App Package** 的运行环境装配方案。它仅声明版本引用，不重复复制底层数据资产。
_Avoid_: Monolithic zip, Data Pack, Scenario

**App Package**:
按内容寻址打包的不可变应用便携包（`app-package`），封装 **App Manifest**、页面与可选沙箱源码、**Analytical Query** 定义与版本依赖声明，严禁包含患者临床记录、`Case Truth` 或凭据；导入后一律落为当前用户个人草稿。
_Avoid_: Operational backup, Patient data export, Disease Pack

**Analytical Query**:
绑定受权临床读模型或 **Clinical Lakehouse** 视图、带显式 **Data Lineage**、统计比率口径与参数契约的可复现声明式查询定义，永不暴露 `Case Truth` 或 `Hidden Fact`。
_Avoid_: Raw SQL string, Unified Resource Registry, FHIR Resource

**Runtime Assembly Profile**:
某个本地运行实例持久化保存的模块与资产装配状态，记录启用的功能模块、已激活的数据包版本与远端分发配置，与受版本控制的项目定义文件分离。
_Avoid_: Git config, Hospital Configuration Pack, Workspace state

## 病例来源、多模态素材与离仓分发

**Case Source**:
经 **Data Classification** 与 **De-identification Attestation** 校验后导入或编撰的只读不可变原始病例档案，携带显式来源类型（去标识真实病例、公开数据集或人工编撰）。它永不伪装为本院实际签署或执行的诊疗记录。
_Avoid_: Synthetic Patient Profile, Golden Case, local Encounter

**Clinical Lakehouse**:
与医院日常事务运行库物理隔离的版本化分析型数据层，用于承载标准化专病队列、统计宽表与可时间回溯的数据快照。
_Avoid_: Operational HIS database, FHIR Resource Store, live ledger

**Artifact Remote**:
用于离仓托管、上传与拉取大体积 **Dataset Package**、**Case Pack** 与多模态媒体对象的外部存储与分发端点，独立于代码版本库运行。
_Avoid_: Git repository, local cache, operational database

**Imaging Asset**:
清单登记的一套去标识真实影像及其来源、许可、完整性哈希、结构化标注与 **Report Content Revision**。它不携带患者身份或病史，也不是本院某次 **Imaging Study** 事实。
_Avoid_: Imaging Study, attachment, patient record, PACS object

**Imaging Catalog**:
仓库公开登记的 **Imaging Asset** 元数据清单与病例匹配规则；原始像素文件留存于受控存储而非代码仓库。
_Avoid_: Asset directory, reference database, image archive

**Report Content Revision**:
**Imaging Asset** 或 **Slide Asset** 的一份中文报告内容及其核对记录。只有通过自动一致性核对并经人工复核通过的修订才算已发布；它不是本院对某位患者签发的诊断报告。
_Avoid_: Diagnostic report, report version, draft

**Slide Asset**:
病理素材清单登记的一张去标识真实 H&E 数字切片及其来源、许可、层级参数、完整性哈希、来源临床字段与 **Report Content Revision**，独立于 **Imaging Asset** 安装与维护。
_Avoid_: Whole slide file, label image, pathology report, Imaging Asset
