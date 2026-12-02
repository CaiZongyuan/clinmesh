# 数据架构与素材边界

本文是 ClinMesh 两区数据合规红线、仓内单一受控目录 `data/`、四类物理存储隔离（Operational SQLite、Data Catalog SQLite、可选 DuckLake 湖仓与 Blob Store）、只读参考／指南库、公开去标识影像与病理素材边界以及隐私隔离的汇总导航入口。详细表结构、校验算法与运维命令归各 owner 文档拥有，架构取舍见[数据底座与黄金病例治理决策](decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)。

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
| 公开去标识病理数字切片素材 | Zone 1 仅存 [病理切片素材清单](../data/pathology/README.md)（`public-deidentified` + 发布方去标识声明），TCGA-BRCA 金字塔切片（最高 20×）留在本机 Zone 2 `.data/pathology-assets/`，独立安装与修复 | `pnpm pathology:sync`、`pnpm pathology:verify`、`pnpm pathology:repair` | [病理切片会诊使用指南](guides/pathology.md)、[仿真、病例与素材](architecture/simulation.md#107-影像素材与病例影像准备) |

## 事务一致性、隔离与脱敏边界

- **单事务强一致与可恢复写意图**：所有业务写操作走共享 `CommandExecutor` 短 `BEGIN IMMEDIATE` 事务，将业务事实、FHIR current/history/Search 索引、幂等回执、`AuditEvent`、`Action Trace` 与 `outbox` 原子提交；外部模拟与模型调用留在事务外，结果未知统一凭原幂等键查回执，详细规则见[存储与事务](architecture/storage.md#96-sqlite-事务)与[安全与可靠性](architecture/security-and-reliability.md)。
- **离仓推送 fail-closed 可见性守卫**：通过设置页 `artifactRemotes` 或 `clinmesh data` CLI 推送 `clinmesh.pack.v1` 时，系统强制校验目标 S3 桶或 Hugging Face 仓库的可见性配置，默认阻断将 `deidentified-real`、`controlled-deidentified` 或不可再分发资产推送至公开远端；远端密钥仅存于本机受保护凭据库或环境变量，绝不写入 Git、Manifest 或日志。
- **只读像素与零像素 Agent 边界**：放射帧块与病理瓦片仅经受鉴权的只读接口按单块 `<= 2 MiB`、`Cache-Control: private, no-store` 流式返回给浏览器阅片器，不写入业务库或审计链；Agent 仅读取文字报告，不在视觉或日志侧消费真实像素。
- **只读研究输入边界**：本地 `references/` 目录被 Git 忽略，仅供工程研究参考，绝不参与构建、运行时读取或公开文档门户投影。
