# 数据架构与素材边界

本文是 ClinMesh 两区数据合规红线、仓内单一受控目录 `data/`、四类物理存储隔离（Operational SQLite、Data Catalog SQLite、可选 DuckLake 湖仓与 Blob Store）、库外私有患者资料原件目录、只读参考／指南库、公开去标识影像与病理素材边界以及隐私隔离的汇总导航入口。详细表结构、校验算法与运维命令归各 owner 文档拥有，架构取舍见[数据底座与黄金病例治理决策](decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)。

## 两区数据合规红线与隐私隔离

- **Zone 1（Git 仓库与公开文档门户）**：永久严禁提交真实患者病例、原始第三方数据集、不可再分发参考目录与 `Case Truth`；仓库单一受控目录 `data/`（`data/manifests/`、`data/hospital-packs/`、`data/imaging/`、`data/pathology/`、`data/recipes/`、`data/view-definitions/`）仅存声明式 Manifest、医院配置包、SQL on FHIR v2 视图定义、摄取配方、公开去标识素材清单与小规模纯合成／CC0 夹具，严禁进入公开文档门户（由 `apps/docs/public-manifest.ts` 的 `FORBIDDEN_PUBLIC_PREFIXES` 与 `verify-docs-dist` 守门）。
- **Zone 2（本机 `.data/` 与受控导入资产）**：允许本机导入授权开源数据集与已完成去标识化的真实病例，入库前必须通过 `Asset Manifest`（`clinmesh.asset.v1`）的强制 `Data Classification`（`synthetic` / `public-deidentified` / `controlled-deidentified` / `reference-licensed`）、许可再分发权与 `De-identification Attestation` 校验；**未脱敏原始 PHI 与真实生产医院／医保／支付凭证全境永久禁止**，不连接真实医院、真实医保或第三方支付平台。运行期第三方云端 LLM API 外发硬拦截（Zone 3 `llmEgressPolicy` 网关阻断）在本期有意不实施，仅在 Manifest 保留资产分类与许可元数据。
- **四个互不混写的数据边界**：不可变来源档案（`Case Source` / `Synthetic Patient Profile Revision`，独立只读外部病历命名空间）、私有 `Case Truth`、本院运行事实（operational SQLite 的 FHIR R5 与领域表）、以及资产目录／可选湖仓与只读参考指南库彼此物理或逻辑隔离，禁止双向同步或跨边界回填。
- **隐藏真值硬隔离**：`Case Truth`、未揭示的 `Hidden Fact` 与影像／病理素材绑定信息仅在仿真解析器及受控管理员核对入口可读，绝不进入普通 HIS 读模型、FHIR Search、`Clinical Read View`、`Clinician Assistant` 上下文、`clinmesh` CLI 输出或可选 `@clinmesh/agent-mirage` 只读 VFS（由 Mirage `SessionProfile` `hide` 策略与字段剥离双重阻断）。

## 数据层与资产全景

| 数据类别 | 权威介质与生命周期 | 更新与校验入口 | 详细 Owner |
| --- | --- | --- | --- |
| 本院运行事实（FHIR R5 + 领域表） | 单进程 file-backed operational SQLite（`.data/clinmesh.sqlite`，WAL、复合键 `workspace_id + epoch` 隔离、100% 单模块表所有权、append-only 审计与持久 outbox） | `db:migrate`、`db:verify`、`db:backup`、`db:restore` | [存储与事务](architecture/storage.md) |
| 统一数据目录与契约元数据 | `.data/clinmesh-catalog.sqlite`（`@clinmesh/data-foundation/catalog`），登记 7 类既有资产与外部导入资产的 `clinmesh.asset.v1` / `clinmesh.contract.v1`、血缘、质量校验运行及 Frictionless/ODCS 3.2 导出 | `/api/data/v1/catalog/*`、`clinmesh data list` / `inspect` / `schema` / `sync` | [存储与事务](architecture/storage.md)、[数据底座决策](decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md) |
| 可选临床湖仓与离仓分发包 | 按需懒加载 `.data/lake/`（`@duckdb/node-api` DuckLake Parquet + `data/view-definitions/` SQL on FHIR v2）、`BlobStorePort`（`.data/blobs/` 与 S3/R2 SigV4）及 `clinmesh.pack.v1` 不可变便携包（Local / S3 / R2 / Hugging Face / 只读 HTTPS，带 fail-closed 可见性守卫与可选外部 Recipe Runner 协议） | `/api/data/v1/lakehouse/*`、设置页 `artifactRemotes`、`clinmesh data pack` / `remote` | [存储与事务](architecture/storage.md)、[数据底座决策](decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md) |
| 医院配置包与版本冻结 | 声明式 `data/hospital-packs/cn-renhe-general/`（经 `ReferenceProviderPort` 对接参考标准包），每个 `Epoch` 创建时冻结配置与参考库版本，切换仅对新 `Epoch` 生效 | 设置页 `modulesAndPacks`、`HospitalPackService` | [系统范围与拓扑](architecture/system.md)、[仿真、病例与素材](architecture/simulation.md) |
| 黄金病例、真值与世代重放 | 来源中性 `Case Source -> Golden Case / Case Pack -> Case Run`（`GoldenCaseCompiler`），含不可变只读外部病历、`Authored Case Pack`、`Patient Persona`、`Investigation Result Snapshot` 与 `Epoch` 隔离状态 | 页面准备、`clinmesh admin authored-case-pack prepare`、`CasePackMaterializerService`、Epoch reset | [仿真、病例与素材](architecture/simulation.md) |
| 全国临床参考目录与离线 DRG 资料 | 仓库 `data/manifests/` 锁定清单驱动的独立只读 Reference SQLite（ICD-10、药品、`laboratory-cn`）与精简物理存储的离线 DRG 资料包（`.data/drg-reference/`） | `pnpm reference:sync`、`drg:prepare`、`drg:rules:prepare` | [FHIR 与 Command 合同](architecture/fhir-and-commands.md#54-中国术语与参考数据策略)、[DRG 离线资料储存合同](architecture/drg-reference-storage.md)、[DRG 条件分组](architecture/drg-grouping.md) |
| 离线临床指南全文库 | 仓库 `data/manifests/` 锁定清单与叠加层驱动的独立只读 Guideline SQLite（58 份锁定来源、原件 SHA-256 与 FTS5 索引、成人／儿科人群隔离与用途策略控制） | `pnpm guidelines:prepare`、`pnpm guidelines:sync` | [临床决策支持与质控](architecture/clinical-decision-support.md#免费指南全文库与共享指南专题注册表)、[部署指南](guides/deployment.md#免费指南全文同步) |
| 公开去标识放射影像素材 | Zone 1 仅存 [影像素材清单](../data/imaging/README.md)（`public-deidentified` + 发布方去标识声明），DICOM 源件与规范帧块留在本机 Zone 2 `.data/imaging-assets/`，不入 Git、SQLite、日志或模型输入 | `pnpm imaging:sync`、`pnpm imaging:verify`、`pnpm imaging:repair` | [影像检查使用指南](guides/imaging.md)、[仿真、病例与素材](architecture/simulation.md#107-影像素材与病例影像准备) |
| 可选三维影像侧车工作空间（`medical-spatial`） | 本机 Zone 2 独立目录 `.data/medical-spatial/{research,clinical-studies}/`（独立侧车 `core.sqlite` 与导入体数据缓存），严格与 Operational SQLite 物理隔离、零业务库写入；仅限已登录人类职工经受管回环租约访问，严禁进入 Git、公开文档门户、日志或智能体上下文 | `/api/medical-spatial/v1/*`、`CLINMESH_MEDICAL_SPATIAL_ROOT` | [影像检查使用指南](guides/imaging.md#可选三维影像工作台与临床只读-mpr)、[Medical Spatial 可选侧车插件决策](decisions/implemented/architecture/2026-12-29-medical-spatial-optional-plugin.md) |
| 公开去标识病理数字切片素材 | Zone 1 仅存 [病理切片素材清单](../data/pathology/README.md)（`public-deidentified` + 发布方去标识声明），TCGA-BRCA 金字塔切片（最高 20×）留在本机 Zone 2 `.data/pathology-assets/`，独立安装与修复 | `pnpm pathology:sync`、`pnpm pathology:verify`、`pnpm pathology:repair` | [病理切片会诊使用指南](guides/pathology.md)、[仿真、病例与素材](architecture/simulation.md#107-影像素材与病例影像准备) |
| 患者端上传的外院资料原件（`patient_document`） | 归属 `clinical-evidence`；元数据存于库内 Operational SQLite，原件文件存于库外按数据库路径隔离的私有目录（不随数据库备份），经未核对 R5 `DocumentReference` 引用。仅当前责任人类门诊医生按版本检视，患者无原件读取接口，不开放智能体访问；合成／授权预问诊资料图片仅在管理员显式配置专用 `vision` 识别服务并通过 `ByokSsrfGuard` 与 `external-llm` 策略时，经重编码剥离元数据后瞬时送入该专用识别器提取客观摘录，原件正文与像素绝不进入对话模型上下文、临床助手、SQLite 或日志；严禁真实未脱敏 PHI | 患者通道上传、专用 `vision` 受控识别、医生核验／归档与定时回收 | [存储与事务](architecture/storage.md#患者原件)、[检验、检查与报告](architecture/examinations-and-reports.md#外院资料原件)、[Agent 接入](architecture/agent-integration.md#外院资料权限) |
| 就诊事实与患者自述原话（`visit_fact_snapshot`、`clinical_reported_fact`） | 均归属 `clinical-evidence`，存于库内 Operational SQLite（随数据库备份），不直接投影为 FHIR 资源。仅当前责任医生及受权内部流程按规则读写，患者仅见本任务相关事实；采信操作仅限人类医生且自述采信前不进入评分或红线，严格遵循合成与去标识约束 | 医生读写接口、内部端口与人工采信命令 | [存储与事务](architecture/storage.md#领域表)、[临床决策支持与质控](architecture/clinical-decision-support.md#患者自报事实与草稿采纳)、[就诊事实决策](decisions/implemented/architecture/2026-12-17-visit-facts.md) |
| 预问诊任务与交接包（`previsit_task`） | 归属 `previsit`，存于库内 Operational SQLite（随数据库备份），不投影为 FHIR 资源。患者仅见本人任务进度、原话与回执，内部诊断与隐藏疾病／专病包守卫不进入患者视图、交接包或模型上下文；接诊后按当前照护权限供门诊医生与受权智能体读取，采信前不进入评分或红线 | 独立患者通道与诊前交接读取 | [门诊业务流程](architecture/outpatient-workflows.md#诊前补充病史)、[Agent 接入](architecture/agent-integration.md#agent-cli-与-operation-catalog)、[预问诊任务决策](decisions/implemented/architecture/2026-12-17-previsit-task.md) |
| 患者通道会话与同意（`patient_channel_session`、`patient_channel_consent`） | 均归属 `identity`，存于库内 Operational SQLite；会话仅存凭证摘要且与职工及智能体认证隔离（不投影 FHIR，恢复备份时吊销，签发限人类职工）。同意记录随数据库备份并只读投影为 R5 `Consent`，退订仅限本人经通道执行，不开放模型或职工代写 | 患者通道入口签发与同意接口 | [安全与可靠性](architecture/security-and-reliability.md#患者通道认证)、[患者通道会话决策](decisions/implemented/architecture/2026-12-11-patient-channel-session.md)、[患者通道同意决策](decisions/implemented/architecture/2026-12-13-patient-channel-consent.md) |

## 开发沙箱的内置资料

内置参考种子是独立版本的小规模参考发布，含项目编制的合成条目、公开标准的编码和名称，以及供仿真的检验定义、单位、标本和参考区间。开发沙箱挂载完整目录后，既有种子诊断仍可按原发布号只读校验与展示；当前发布列表、目录搜索和新诊断选择使用挂载目录。`live` 不加载种子。指南锚点清单保存官方专病包引文的定位与哈希元数据。参考发布与指南核验可独立切换，两个等级都在运行时能力矩阵显示。挂载全量参考库和指南原文库的步骤见[部署指南](guides/deployment.md#3-参考目录drg-与指南同步)。

## 六类分层数据包与状态说明

在设置页 **模块与数据包（`/settings/modules`）** 与 `clinmesh data pack` 中，ClinMesh 将所有版本化数据资产分为六类彼此独立的分层数据包，并按 `Epoch` 冻结历史版本：

| 数据包类型（`packKind`） | 通俗定位 | 典型内容与当前仓内示例 | 何时使用 / 切换 |
| --- | --- | --- | --- |
| 医院配置包（`hospital-config-pack`） | 定义“这是一所什么样的医院” | 声明式科室、病区床位、本院药品与检查价目、耗材目录与院内支付政策，如 `cn-renhe-general`（`data/hospital-packs/cn-renhe-general/pack.json`） | 更换模拟医院、调整本院目录或价目表后，应用并开启新 `Epoch` |
| 参考标准包（`reference-package`） | 国家/国际医学“大字典” | 全量离线 ICD-10 诊断编码、全国医保药品、检验项目码与 CHS-DRG 3.0 离线规则，如 `clinmesh-cn-health`、`clinmesh-drg-offline`、`clinmesh-drg-rules` | 升级国家术语/编码目录版本，或切换不同地区的参考标准字典 |
| 临床知识包（`knowledge-package`） | 医生与临床助手查阅的“参考书” | 来源核验且版本锁定的临床指南全文、专病路径与 FTS5 检索索引，如 `clinmesh-guidelines`（58 份锁定来源） | 更新指南版本或导入专科知识库，与医院配置及患者病例独立升级 |
| 临床病例包（`case-pack`） | 供演练与评测使用的“标准病例考卷” | 含不可变外部既往史、患者虚拟人设、媒体哈希引用及仅管理员可读的隔离真值包，如 `clinmesh-authored-cases`（含 PCI 及心肾黄金病例） | 从 DuckLake 编译新黄金病例，或经远端仓库拉取评测集后投入演练 |
| 科研数据包（`dataset-package`） | 用于科研分析与造病例的“成批临床队列” | Bronze / Silver / Gold 科研宽表 Parquet、开源 FHIR 数据集或公开影像/病理素材清单，如 `clinmesh-imaging-lidc`、`clinmesh-pathology-tcga-brca` | 按需选配（默认无需工作区绑定）；大体积包托管于 S3/R2 或 Hugging Face 私有仓按需拉取 |
| 环境组合包（`environment-bundle`） | 锁定整套环境的“组合配方单” | 只声明式引用医院配置、参考、知识、病例与科研数据包的具体版本号，不重复复制大文件 | 团队协作、论文评测或跨机器一键复现同一套模拟医院与病例基线 |

- **工作区活跃 vs. 工作区未绑定 vs. Epoch 冻结**：`工作区活跃` 表示当前工作区为下一个新 `Epoch` 选定的目标版本；`工作区未绑定` 表示该按需分层（如科研数据包或环境组合包）尚未指定默认目标，属正常状态；带锁标志的 `epoch-N` 表示运行中纪元创建时已永久锁死的版本，历史病历与费用账单绝不会被后续切换篡改。
- **已安装本地包 / 声明式配置 / 目录已登记**：`已安装本地包`（本机 `.data/packs/` 下的 `clinmesh.pack.v1` 便携包）与 `声明式配置`（仓内 `data/hospital-packs/`）携带完整文件与校验清单，支持 **校验 SHA-256** 与 **应用并开启新 Epoch** 热生效（免重启服务）；`目录已登记` 是系统从仓内锁文件同步到 `.data/clinmesh-catalog.sqlite` 的内置资产元数据，尚未打包为独立便携包，安装或拉取为本地便携包后即可解锁校验与热切换。

## 事务一致性、隔离与脱敏边界

- **单事务强一致与可恢复写意图**：所有业务写操作走共享 `CommandExecutor` 短 `BEGIN IMMEDIATE` 事务，将业务事实、FHIR current/history/Search 索引、幂等回执、`AuditEvent`、`Action Trace` 与 `outbox` 原子提交；外部模拟与模型调用留在事务外，结果未知统一凭原幂等键查回执，详细规则见[存储与事务](architecture/storage.md#96-sqlite-事务)与[安全与可靠性](architecture/security-and-reliability.md)。
- **离仓推送 fail-closed 可见性守卫**：通过设置页 `artifactRemotes` 或 `clinmesh data` CLI 推送 `clinmesh.pack.v1` 时，系统强制校验目标 S3 桶或 Hugging Face 仓库的可见性配置，默认阻断将 `deidentified-real`、`controlled-deidentified` 或不可再分发资产推送至公开远端；远端密钥仅存于本机受保护凭据库或环境变量，绝不写入 Git、Manifest 或日志。
- **患者原件与通道令牌隔离**：患者上传的外院资料原件独立存于库外私有目录（不随数据库备份），原件正文、文件名与通道入口明文不入 Git、SQLite、日志或对话模型上下文（合成／授权图片仅在管理员显式配置专用 `vision` 识别服务并经 `ByokSsrfGuard` 与 `external-llm` 放行时，重编码去元数据后瞬时送入该专用识别器提取结构化摘录）；数据库恢复时统一吊销既有患者通道会话，详见[存储与事务](architecture/storage.md#患者原件)与[安全与可靠性](architecture/security-and-reliability.md#患者通道认证)。
- **只读像素与零像素 Agent 边界**：放射帧块与病理瓦片仅经受鉴权的只读接口按单块 `<= 2 MiB`、`Cache-Control: private, no-store` 流式返回给浏览器阅片器，不写入业务库或审计链；启用可选 `medical-spatial` 侧车插件时，三维科研工作台与临床只读 CT MPR 均严格限定已登录人类职工（`HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` + `assistantEnabled: false` + `data-agent-hidden`），Agent 仅读取文字报告，不在视觉或日志侧消费真实像素。
- **只读研究输入边界**：本地 `references/` 目录被 Git 忽略，仅供工程研究参考，绝不参与构建、运行时读取或公开文档门户投影。
