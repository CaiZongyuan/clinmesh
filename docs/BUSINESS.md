# 医院业务全景

本文是 ClinMesh 中国公立医院业务域的权威导航入口，汇总岗位全景、四上下文领域语言、门诊纵向业务本体切片及六大临床流程 owner 路由。具体状态机、校验规则与边界条件均归各详细 owner 拥有，本文不重复其合同正文。

## 公立医院业务域全景

ClinMesh 以中国公立医院真实岗位交接为核心组织业务，在单一共享业务内核上运行十个合成医院岗位（挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办、管理员）及受控检验／放射／病理系统执行者：

- **门诊闭环**：一个 `Encounter` 贯穿现场挂号、分诊体征、自由问诊、12 字段结构化病历签署、主次诊断确认、独立医技检查预付费放行与报告已阅、本院药房与国家参考目录外延处方分轨、七项完诊门禁、合并收款与逐分配原路退款及药房发药结案。
- **住院与手术闭环**：涵盖门诊住院证转收与直接入院、床位互斥占床、长期／临时／PRN 医嘱排班与护士校对停嘱、按采血管合管送检、药房集中发药与护士实测给药、三方责任转科、冠脉造影与同台转 PCI（Ad-hoc PCI）及台内基数用药、耗材预留与净差额核实、出区召回清床、不可变病案首页归档、CHS-DRG 3.0 分组推演与医保办模拟核定，以及结算与归档后的关联财务与医保重算。
- **专病循证与双层质控**：跨门诊与住院共享确定性临床评分算子、心血管及术后专病医嘱组套与禁忌预筛、离线指南专题注册表，以及不可越权药事安全红线与受审计 `Clinical Override` 双层事中质控。

## 四上下文词汇表导航

ClinMesh 通过根级 [Glossary Map](../GLOSSARY-MAP.md) 将统一领域语言拆分为四个边界清晰的上下文，确保医院业务概念、数据资产治理机制、仿真评测机制与系统技术实现互不污染：

| 上下文 | 职责与边界 | 词汇表入口 |
| --- | --- | --- |
| 医院业务域（Clinical HIS） | 纯中国公立医院临床与院务概念，包含人员岗位、`Business Action`、`Automation`、`Authorization Policy`、就诊、诊断、医技、处方医嘱、收费医保、DRG 与库存 | [clinical-his/GLOSSARY.md](glossaries/clinical-his/GLOSSARY.md) |
| 数据资产与治理域（Data Assets & Governance） | `Data Asset`、`Asset Manifest`、`Data Catalog`、`Data Contract`、`Data Lineage`、`Data Ingestion Recipe`、`Reference Data Package`、`Hospital Configuration Pack`、`Case Source`、`Clinical Lakehouse`、多模态素材与 `Artifact Remote` 离仓分发 | [data-governance/GLOSSARY.md](glossaries/data-governance/GLOSSARY.md) |
| 仿真与评测域（Simulation & Evaluation） | 可重复模拟医院运行环境、`Workspace`/`Epoch`、`Scenario`、`Golden Case`、`Case Pack`、`Case Run`、`Case Truth`、`Reveal Policy`、`Virtual Patient`、结果快照与 `Evaluation Subject` | [simulation/GLOSSARY.md](glossaries/simulation/GLOSSARY.md) |
| 系统与智能体协作域（System & Agent Collaboration） | `Actor`、`Command`、`FHIR Projection`、`Audit Event`、`Clinician Assistant` 原位协作机制，以及 `Ontology Suite`、`Implementation Binding`、`Public Manifest` | [system-agent/GLOSSARY.md](glossaries/system-agent/GLOSSARY.md) |

## 门诊纵向业务本体切片

在文字架构合同之外，ClinMesh 以与代码实现解耦的 `Ontology Suite` 沉淀机器可校验的医院业务语义，首个纵向切片覆盖普通门诊闭环：

- **业务语义源（`docs/ontology/outpatient/`）**：采用无损兼容的 `ontology-plus` YAML 套件组织 11 类正交业务模型，显式声明门诊实体、生命周期状态机、`Business Action`、`Automation`（M4 事件驱动联动）与 `Authorization Policy`（M5 完整准入策略），不含框架或数据库实现词。
- **独立实现绑定（`Implementation Binding`）**：在独立绑定层将本体语义标识映射到真实 `hisOperationCatalog` 操作、FHIR R5 资源、前端组件与源码锚点；重构后端或界面实现时只调整绑定声明，不修改业务语义。
- **自包含校验与查询内核（``packages/ontology/``）**：提供无服务端依赖的解析、跨模型引用校验与只读图谱查询能力，由 `pnpm verify:ontology` 持续守卫语义一致性，并按 `Public Manifest` 投影到交互式文档门户的本体浏览器与合同验证演练场。

## 临床业务流程 Owner 路由

所有详细状态机、前置门禁、版本并发与失败语义以 `docs/architecture/` 对应 owner 文档为准：

| 业务子域 | 覆盖内容摘要 | 详细 Owner |
| --- | --- | --- |
| 跨流程共享边界 | 跨岗位状态机总览、连续办理私稿与逐项原回执恢复、兼容锚点路由 | [临床业务流程](architecture/clinical-workflows.md) |
| 门诊诊疗闭环 | 现场挂号、院后复诊来源冻结、自由问诊、12 字段结构化病历与签署门禁、诊断与七项完诊门禁 | [门诊业务流程](architecture/outpatient-workflows.md) |
| 住院与手术闭环 | 登记分床、三方转科、手术六要素与知情同意、同台造影转 PCI、耗材核实、出区清床、病案归档与 DRG 核定 | [住院与手术流程](architecture/inpatient-workflows.md) |
| 处方、医嘱与药事 | 门诊本院／外延处方分轨、住院长临医嘱排班、共享药事安全与受控给药途径、药房发药与护士执行 | [处方、医嘱与药事](architecture/orders-and-pharmacy.md) |
| 检验、检查与报告 | 四类医技共享内核、门诊预付费放行与取消门禁、住院按采血管合管送检、无像素功能检查、放射、病理与报告修订 | [检验、检查与报告](architecture/examinations-and-reports.md) |
| 收费、结算与医保 | 门诊多费用合并收款与逐分配原路退款、住院预交金与首次冻结结算、甲乙丙品规医保、DRG 推演与结算后更正 | [收费、结算与医保](architecture/billing-and-insurance.md) |
| 临床决策支持与质控 | 专病风险评估与六项确定性算子、专病及术后医嘱组套预筛、离线指南专题、四关口双层质控与 `Clinical Override` | [临床决策支持与质控](architecture/clinical-decision-support.md) |
| CHS-DRG 条件分组 | CHS-DRG 3.0 原程序条件编译、住院输入与冻结规则、离线规则包与独立对照 | [CHS-DRG 条件分组合同](architecture/drg-grouping.md) |

## 相关入口

- 数据来源、合成数据原则、离线参考库与影像／病理素材边界见[数据架构与素材边界](DATA.md)。
- 系统拓扑、FHIR R5 互操作与 Agent 集成边界见[系统架构](ARCHITECTURE.md)。
- 全院能力与装配边界地图见 [Preview 功能地图](guides/feature-map.md)，十个职工岗位与患者端分步操作见[十个职工岗位与患者操作手册](guides/role-playbooks.md)。
- 固定冠脉病例跨岗位实操见 [PCI 黄金病例演示](guides/pci-demo.md)。
