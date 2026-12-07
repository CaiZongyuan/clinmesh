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

**Data Nature**:
描述 **Data Asset** 观测真实性属性的正交分类，区分真实观测数据（`observed`）、纯合成或模拟数据（`simulated`）、真实骨架与本土化或仿真混合数据（`mixed`）以及标准参考字典（`reference`）；它与来源合规分级 **Data Classification** 独立，严禁将 `simulated` 或 `mixed` 资产静默混入真实观测科研或模型训练。
_Avoid_: Data Classification, Provenance, Data Lineage

**Field Derivation**:
描述数据字段生成方式的列级真实性元数据，区分原始观测（`observed`）、标准化归一（`normalized`）、公式派生（`derived`）、统计插补（`imputed`）、人工标注（`annotated`）与合成生成（`synthetic`）；用于在 **Data Contract** 与分析前拦截含合成列或派生标签的字段进入真实观测统计。
_Avoid_: Column type, Data Lineage, Provenance

**Data Usage Policy**:
绑定于 **Data Asset** 的声明式用途权限策略，分别约束读取、分析、模型外发（`llmEgress`）、远端计算、模型训练、导出与再分发七类操作；经务实 Policy Gateway 结合四项永久硬红线与工作区级 `advisory` / `strict` 外发模式及模型 `egressZone` 统一执行。
_Avoid_: RBAC role, file permission, license text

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

**Patient Record Snapshot**:
按内容寻址冻结且跨 **Epoch** 不可变的患者纵向只读投影包（`clinmesh.patient-record.v1`），按七阶段临床时间轴与 `occurredAt` / `recordedAt` / `availableAt` 三时间戳封装 FHIR 资源、问诊记录、字段来源清单与媒体哈希引用，强制剥离 **Case Truth** 与凭据；用于科研与归档投影，不作为第二套可写病历库。
_Avoid_: Live EHR, operational backup, Case Pack

**Research Bundle**:
经两层 **Independent Verifier** 校验通过后按内容寻址发布的跨 **Epoch** 不可变科研复现包（`packKind: 'research-bundle'`、`clinmesh.research-bundle.v1`），封装研究方案、锁定数据集哈希、分析脚本、锁环境清单、规范化指标产物与验证报告；永久标为探索性科研域（`exploratory-research-only`），严禁自动写入临床 **Knowledge Package** 或诊疗规则。
_Avoid_: Knowledge Package, Clinical Document, Disease Pack, unverified notebook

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

## 科研情报与独立校验

**Evidence Record**:
从外部学术论文或离线医学指南中抽取、绑定原文定位锚点（`sourceLocator`）与 PICO 要素的结构化探索性科研证据条目；强制标记 `exploratory-research-only`，与临床 **Knowledge Package**、临床质控或诊疗决策规则保持物理与权限硬隔离。
_Avoid_: Knowledge Claim, Clinical Guideline, Disease Pack rule

**LLM Wiki**:
科研工作室面向特定研究专题按需维护的探索性知识索引与综合笔记页面集合，支持全文检索与 **Evidence Record** 反链；归属探索性科研层（`exploratory-research-only`），不作为临床决策真源或权威医学指南。
_Avoid_: Authoritative guideline, Clinical Document, Disease Pack

**Independent Verifier**:
面向临床科研实验的两层独立校验门禁：Layer 1 为 100% 纯程序确定性硬门禁（核验连接膨胀、单位编码、未来时间泄漏、患者级划分交叉、抽样权重、数据用途策略、观测数据真实性与固定快照复跑哈希），Layer 2 为隔离只读方法学审稿且永不覆写 Layer 1 失败；仅通过校验的实验可发布为不可变 **Research Bundle**。
_Avoid_: Self-grading prompt, subjective LLM judge, Activation Gate

**ContentRights**:
描述文献、指南或公开药品说明书来源许可、国家或地区法域及元数据索引、全文留存、商业使用、AI 推理与再分发权边界的版权治理契约；与患者隐私策略 **Data Usage Policy** 正交，并由工作区 `advisory` / `strict` 策略门禁统一裁决。
_Avoid_: Data Usage Policy, license string, copyright disclaimer

**Retrieval Item**:
经统一检索引擎归一化管理并具备规范去重键的单条文献、指南、药品说明书或临床试验记录，按 `reference-only`、`cached` 与 `retained` 三态演进；区别于发布态不可变的 **Data Asset** 与临床 FHIR 资源。
_Avoid_: Data Asset, raw web scrape, FHIR Resource

**Retrieval Provider**:
实现统一检索、拉取或增量同步契约的外部或本地医学信息源适配器（如离线指南库、PubMed、Europe PMC、Crossref、openFDA 或 RSS）。
_Avoid_: Hardcoded scraper, ad-hoc connector, Data Source

**Retrieval Source**:
工作区共享维护的具体期刊、专题查询或 RSS 采集源实例，独立记录游标、条件请求指纹与最后成功水位，供多名医生按个人关键词订阅消费。
_Avoid_: Research Topic, user bookmark, subscription row
