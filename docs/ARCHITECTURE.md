# 系统架构

ClinMesh 是面向 Agent 的中国公立医院仿真 HIS，采用单进程 TypeScript 模块化单体架构：共享 6 个单向 DAG 工作区包（`contracts`、`core`、`ontology`、`ui`、`data-foundation` 与可选 `agent-mirage`），后端收敛为薄 `kernel/` 与 L1–L4 共 21 个规范模块（3 `core` + 10 `domain` + 8 个可物理删除的 `optional` 插件，由 `ModuleHost` 三阶段自装配、全表单主所有权与 54 条外键／0 条跨世界导入门禁守卫），前端交付单实例多空间 Web 工作台（`shell/` + 12 个按域对齐的 `features/*` + 4 个按需懒加载 `plugins/*`，内置 `pi-durable` 临床助手、`@ui-sdk/react` 原位协作、语音交互与模块／部署策略设置）及 `clinmesh` Agent CLI。人类岗位、内置临床助手、可选 Mirage 只读探索与任务 Agent 复用同一业务内核，支持 `sandbox` 与合规初始化后的 `live × specialist-lite` 五套预设装配，当前范围与边界见[系统范围与拓扑](architecture/system.md#1-背景与目标)及[当前实现状态](architecture/system.md#15-首期实现状态)。

## 按任务查找合同

| 任务 | 详细 owner |
| --- | --- |
| 修改照护团队、交接窗口、访问裁决或请求级执业岗位 | [安全与可靠性](architecture/security-and-reliability.md#照护团队与请求级执业岗位) |
| 修改 `clinical-proposal` 装配、待签批变更、工作面、执行绑定或恢复 | [模块装配](architecture/system.md#待签批变更装配)、[临床工作流](architecture/clinical-workflows.md#待签批变更与工作面)与[静默事务](architecture/storage.md#sqlite-事务) |
| 确认系统定位、双层模块化单体边界、21 个服务端模块（含 8 插件）、`ModuleHost` 五套预设装配、11 窄端口与跨领域保证 | [系统范围与拓扑](architecture/system.md) |
| 修改 FHIR 能力、资源映射、术语、Search 或 HIS Command 接口 | [FHIR 与 Command 合同](architecture/fhir-and-commands.md) |
| 修改内置 `pi-durable` 临床助手、能力策略、UI 桥接、审批门禁、可选 Mirage 探索或 Agent CLI | [Agent 接入与能力边界](architecture/agent-integration.md) |
| 查看临床闭环总览、跨岗位交接路由或集中办理私稿与逐项原回执恢复 | [临床业务流程](architecture/clinical-workflows.md) |
| 修改门诊挂号、自由问诊、12 字段结构化病历签署、门诊诊断或完诊门禁 | [门诊业务流程](architecture/outpatient-workflows.md) |
| 修改住院登记入科、转科、PCI 与手术耗材核实、术后核查、出院清床、病案归档或院内 DRG 核定 | [住院与手术流程](architecture/inpatient-workflows.md) |
| 修改门诊内外延处方、住院长期与临时医嘱、药事安全规则、药房发药或护士校对与给药执行 | [处方、医嘱与药事](architecture/orders-and-pharmacy.md) |
| 修改检验申请与送检、门诊独立检查门禁、心电/超声功能检查、放射阅片、病理会诊或报告已阅与修订 | [检验、检查与报告](architecture/examinations-and-reports.md) |
| 修改收费账单、共享收款、多费用合并收退、住院预交金与首次冻结结算、患者医保待遇或结算后财务更正 | [收费、结算与医保](architecture/billing-and-insurance.md) |
| 修改专病风险评估与确定性算子、心血管医嘱组套、免费指南全文与专题、或双层事中临床质控 | [临床决策支持与质控](architecture/clinical-decision-support.md) |
| 修改 CHS-DRG 条件提取、规则包、分组计算或独立对照 | [DRG 条件分组](architecture/drg-grouping.md) |
| 修改 DRG 离线精简物理储存、无损读取或维护命令 | [DRG 离线资料储存合同](architecture/drg-reference-storage.md) |
| 修改 Web 共享包拓扑、`shell/` 与 12 个 `features/*`、4 个懒加载 `plugins/*`、状态所有权、设置装配页或阅片器渲染 | [前端架构](architecture/frontend-architecture.md) |
| 修改四类存储拓扑、SQLite 表所有权、事务、outbox、标识符、数据库运维、模型账本或迁移 | [存储与事务](architecture/storage.md) |
| 修改来源中性黄金病例编译、隐藏事实隔离、虚拟时钟、重放、素材准备或 Epoch 版本冻结 | [仿真、病例与素材](architecture/simulation.md) |
| 修改身份、权限、诊间拉起、8 项部署策略、服务端加密凭据、字段隔离、审计、OpenTelemetry 可观测性或失败恢复 | [安全与可靠性](architecture/security-and-reliability.md) |

## 相邻文档

- [词汇表索引](../GLOSSARY-MAP.md)与[医院业务全景](BUSINESS.md)定义四上下文领域语言与门诊本体切片；[数据架构与素材边界](DATA.md)汇总数据与素材隔离；[前端架构](architecture/frontend-architecture.md)与[临床 UI 设计合同](DESIGN.md)定义前端包拓扑与界面规则。
- [部署指南](guides/deployment.md)拥有从 clone 到本地开发、真实世界空库初始化、部署策略、诊间拉起与可观测性运行步骤；[院内接入评估清单与只读探测指南](guides/integration-assessment.md)提供进院前 11 端口评估模板与探测命令；[临床助手能力与协作指南](guides/agent-capabilities.md)说明内置助手、`propose` 提案模式、切片操作面收缩与审批体验。
- [测试策略](TESTING.md)拥有验证层级与合同矩阵；[演进路线图](ROADMAP.md)汇总规划方向；[Issue 规则](engineering/agents/issue-tracker.md)定义正式需求规格与拆票；[Agent Notes](decisions/README.md)拥有非平凡取舍及理由。
- [参考项目评估与采用边界](research/architecture-reference-decisions.md)保留外部证据；当前合同以本页导航的 owner 和实现为准。
