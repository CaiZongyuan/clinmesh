# 数据架构与素材边界

本文是 ClinMesh 数据来源、合成数据原则、只读参考／指南库、公开去标识影像与病理素材边界、以及业务 SQLite 事务与隐私隔离的汇总导航入口。详细表结构、校验算法与运维命令归各 owner 文档拥有，本文不复制其细则。

## 合成数据原则与隐私红线

- **严禁真实患者数据与生产凭证**：所有患者身份、就诊记录、医嘱、收费、医保账户与支付交易均为虚构或合成数据，不连接真实医院、真实医保或第三方支付平台，严禁向仓库、日志、SQLite 或模型输入提交真实患者信息（PHI）或生产密钥。
- **四个互不混写的数据边界**：本地化来源档案（`Synthetic Patient Profile Revision`）、私有 `Case Truth`、本院运行事实（operational SQLite 的 FHIR R5 与领域表）、以及只读参考与指南库彼此物理或逻辑隔离，禁止双向同步或跨边界回填。
- **隐藏真值硬隔离**：`Case Truth`、未揭示的 `Hidden Fact` 与影像／病理素材绑定信息仅在仿真解析器及受控管理员核对入口可读，绝不进入普通 HIS 读模型、FHIR Search、`Clinical Read View`、`Clinician Assistant` 上下文或 `clinmesh` CLI 输出。

## 数据层与资产全景

| 数据类别 | 权威介质与生命周期 | 更新与校验入口 | 详细 Owner |
| --- | --- | --- | --- |
| 本院运行事实（FHIR R5 + 领域表） | 单进程 file-backed operational SQLite（WAL、复合键 `workspace_id + epoch` 隔离、append-only 审计与持久 outbox） | `db:migrate`、`db:verify`、`db:backup`、`db:restore` | [存储与事务](architecture/storage.md) |
| 合成病例、真值与世代重放 | Workspace 级不可变 `Synthetic Case Instance`、`Authored Case Pack`、`Patient Persona`、`Investigation Result Snapshot` 与 `Epoch` 隔离状态 | 页面准备、`clinmesh admin authored-case-pack prepare`、Epoch reset | [仿真、病例与素材](architecture/simulation.md) |
| 全国临床参考目录与离线 DRG 资料 | 独立只读 Reference SQLite（ICD-10、药品、`laboratory-cn`）与精简物理存储的离线 DRG 资料包（`.data/drg-reference/`） | `pnpm reference:sync`、`drg:prepare`、`drg:rules:prepare` | [FHIR 与 Command 合同](architecture/fhir-and-commands.md#54-中国术语与参考数据策略)、[DRG 离线资料储存合同](architecture/drg-reference-storage.md)、[DRG 条件分组](architecture/drg-grouping.md) |
| 离线临床指南全文库 | 独立只读 Guideline SQLite（58 份锁定来源、原件 SHA-256 与 FTS5 索引、成人／儿科人群隔离与用途策略控制） | `pnpm guidelines:prepare`、`pnpm guidelines:sync` | [临床决策支持与质控](architecture/clinical-decision-support.md#免费指南全文库与共享指南专题注册表)、[部署指南](guides/deployment.md#免费指南全文同步) |
| 公开去标识放射影像素材 | “仅用合成数据”原则的窄例外之一：仓库仅存 [影像素材清单](../imaging-assets/README.md)，DICOM 源件与规范帧块留在本机 `.data/imaging-assets/`，不入 Git、SQLite、日志或模型输入 | `pnpm imaging:sync`、`pnpm imaging:verify`、`pnpm imaging:repair` | [影像检查使用指南](guides/imaging.md)、[仿真、病例与素材](architecture/simulation.md#107-影像素材与病例影像准备) |
| 公开去标识病理数字切片素材 | 另一独立窄例外：仓库仅存 [病理切片素材清单](../pathology-assets/README.md)，TCGA-BRCA 金字塔切片（最高 20×）留在本机 `.data/pathology-assets/`，独立安装与修复 | `pnpm pathology:sync`、`pnpm pathology:verify`、`pnpm pathology:repair` | [病理切片会诊使用指南](guides/pathology.md)、[仿真、病例与素材](architecture/simulation.md#107-影像素材与病例影像准备) |

## 事务一致性、隔离与脱敏边界

- **单事务强一致与可恢复写意图**：所有业务写操作走共享 `CommandExecutor` 短 `BEGIN IMMEDIATE` 事务，将业务事实、FHIR current/history/Search 索引、幂等回执、`AuditEvent`、`Action Trace` 与 `outbox` 原子提交；外部模拟与模型调用留在事务外，结果未知统一凭原幂等键查回执，详细规则见[存储与事务](architecture/storage.md#96-sqlite-事务)与[安全与可靠性](architecture/security-and-reliability.md)。
- **只读像素与零像素 Agent 边界**：放射帧块与病理瓦片仅经受鉴权的只读接口按单块 `<= 2 MiB`、`Cache-Control: private, no-store` 流式返回给浏览器阅片器，不写入业务库或审计链；Agent 仅读取文字报告，不在视觉或日志侧消费真实像素。
- **只读研究输入边界**：本地 `references/` 目录被 Git 忽略，仅供工程研究参考，绝不参与构建、运行时读取或公开文档门户投影。
