# 系统架构

ClinMesh 是面向 Agent 的中国公立医院仿真 HIS，采用单进程 TypeScript 模块化单体架构：共享 7 个单向 DAG 工作区包（`contracts`、`core`、`ontology`、`ui`、`data-foundation`、`retrieval` 与可选 `agent-mirage`），后端收敛为薄 `kernel/` 与 L1–L4 共 23 个规范模块（含 L3 共享 `analytics`、`clinical-data`、`retrieval`、`automation` 及 L4 可选 `compute`、`research` 等 8 个可选模块，由 `ModuleHost` 装配、全表单主所有权门禁守卫），前端交付单实例多空间 Web 工作台（`shell/` + 14 个按域对齐的 `features/*`，`AppRail` 六大主空间含 Nature 头版风格 `/research` 医学前沿与科研工作台、`/apps` 可组合临床应用平台、`/data` 数据工作室 `Alt+6`、统一 `/settings/search-sources` 检索源管理与 `/settings/reminders` 定时简报，配顶栏提醒信箱、内置 `pi-durable` 临床助手、`@ui-sdk/react` 全平台 UI 操控总线、语音交互与模块/数据包设置）及 `clinmesh` Agent CLI（含 `data` / `clinical` / `analytics` / `compute` / `research` / `retrieval` / `radar` / `apps` / `automation` 九大平台命令组与 15 份统一 Platform Skills）。人类岗位、内置临床助手、可选 Mirage 只读探索与任务 Agent 复用同一业务内核，当前范围与边界见[系统范围与拓扑](architecture/system.md#1-背景与目标)及[当前实现状态](architecture/system.md#15-首期实现状态)。

## 按任务查找合同

| 任务 | 详细 owner |
| --- | --- |
| 确认系统定位、双层模块化单体边界、21 个服务端模块、`ModuleHost` 装配与跨领域保证 | [系统范围与拓扑](architecture/system.md) |
| 修改自定义临床应用平台（`/apps`、`applications` 模块、DuckDB 语义编译、esbuild React 19 TSX SEP-1865 沙箱与 `app-package`） | [智能体原生应用平台决策](decisions/implemented/architecture/2026-12-03-agent-native-application-platform.md) |
| 修改数据工作室（`/data`）、务实 Policy Gateway、L3 `analytics` 四引擎探索与 `clinical-data` 投影、虚拟患者管理台、科研工作室（`/research`）、本地 `compute` 运行时或协作三组评测 | [数据工作室、虚拟患者与科研平台决策](decisions/implemented/architecture/2026-12-06-data-research-platform-architecture.md) |
| 修改统一医学检索引擎（`@clinmesh/retrieval`）、`ContentRights` 双模治理、Research Radar 订阅雷达、L3 `automation` 持久化定时调度与 `Actor Inbox` | [检索引擎、科研雷达与自动化调度决策](decisions/implemented/architecture/2026-12-07-retrieval-radar-and-automation-engine.md) |
| 修改 FHIR 能力、资源映射、术语、Search 或 HIS Command 接口 | [FHIR 与 Command 合同](architecture/fhir-and-commands.md) |
| 修改内置 `pi-durable` 临床助手、全平台 UI 操控总线、统一 Platform Skills、OpenUI v2、能力策略、审批门禁、可选 Mirage 探索或 Agent CLI | [Agent 接入与能力边界](architecture/agent-integration.md) · [全平台智能体编排与可组合应用决策](decisions/implemented/architecture/2026-12-07-full-platform-agent-orchestration-and-composable-apps.md) |
| 查看临床闭环总览、跨岗位交接路由或集中办理私稿与逐项原回执恢复 | [临床业务流程](architecture/clinical-workflows.md) |
| 修改门诊挂号、自由问诊、12 字段结构化病历签署、门诊诊断或完诊门禁 | [门诊业务流程](architecture/outpatient-workflows.md) |
| 修改住院登记入科、转科、PCI 与手术耗材核实、术后核查、出院清床、病案归档或院内 DRG 核定 | [住院与手术流程](architecture/inpatient-workflows.md) |
| 修改门诊内外延处方、住院长期与临时医嘱、药事安全规则、药房发药或护士校对与给药执行 | [处方、医嘱与药事](architecture/orders-and-pharmacy.md) |
| 修改检验申请与送检、门诊独立检查门禁、心电/超声功能检查、放射阅片、病理会诊或报告已阅与修订 | [检验、检查与报告](architecture/examinations-and-reports.md) |
| 修改收费账单、共享收款、多费用合并收退、住院预交金与首次冻结结算、患者医保待遇或结算后财务更正 | [收费、结算与医保](architecture/billing-and-insurance.md) |
| 修改专病风险评估与确定性算子、心血管医嘱组套、免费指南全文与专题、或双层事中临床质控 | [临床决策支持与质控](architecture/clinical-decision-support.md) |
| 修改 CHS-DRG 条件提取、规则包、分组计算或独立对照 | [DRG 条件分组](architecture/drg-grouping.md) |
| 修改 DRG 离线精简物理储存、无损读取或维护命令 | [DRG 离线资料储存合同](architecture/drg-reference-storage.md) |
| 修改 Web 共享包拓扑、`shell/` 与 14 个 `features/*`、六大主空间、状态所有权、设置装配页或阅片器渲染 | [前端架构](architecture/frontend-architecture.md) |
| 修改四类存储拓扑、SQLite 表所有权、事务、outbox、标识符、数据库运维、模型账本或迁移 | [存储与事务](architecture/storage.md) |
| 修改来源中性黄金病例编译、三段式虚拟患者管理台、协作三组评测与 Skill 回归门禁、隐藏事实隔离、虚拟时钟、重放、素材准备或 Epoch 版本冻结 | [仿真、病例与素材](architecture/simulation.md) |
| 修改身份、权限、字段隔离、审计、请求限制或失败恢复 | [安全与可靠性](architecture/security-and-reliability.md) |

## 相邻文档

- [词汇表索引](../GLOSSARY-MAP.md)与[医院业务全景](BUSINESS.md)定义四上下文领域语言与门诊本体切片；[数据架构与素材边界](DATA.md)汇总数据与素材隔离；[前端架构](architecture/frontend-architecture.md)与[临床 UI 设计合同](DESIGN.md)定义前端包拓扑与界面规则。
- [部署指南](guides/deployment.md)拥有从 clone 到运行与升级的操作步骤；[临床助手能力与协作指南](guides/agent-capabilities.md)说明内置助手操作与审批体验。
- [测试策略](TESTING.md)拥有验证层级与合同矩阵；[演进路线图](ROADMAP.md)汇总规划方向；[Issue 规则](engineering/agents/issue-tracker.md)定义正式需求规格与拆票；[Agent Notes](decisions/README.md)拥有非平凡取舍及理由。
- [参考项目评估与采用边界](research/architecture-reference-decisions.md)保留外部证据；当前合同以本页导航的 owner 和实现为准。
