# 医院业务全景

本文是 ClinMesh 中国公立医院业务域的权威导航入口，汇总岗位全景、四上下文领域语言、门诊纵向业务本体切片及六大临床流程 owner 路由。具体状态机、校验规则与边界条件均归各详细 owner 拥有，本文不重复其合同正文。

## 公立医院业务域全景

ClinMesh 以中国公立医院真实岗位交接为核心组织业务，在单一共享业务内核上运行十一个合成医院岗位（挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办、随访护士、管理员）及受控系统执行者（检验／放射／病理、诊前直入、随访、患者通道与后台）；两轴运行装配支持 `sandbox` 与仅用于部署演练及院内接入联调（不接真实患者）的 `live × specialist-lite`（详见[系统范围与拓扑](architecture/system.md)），默认开发演示配置 `m1-outpatient` 关闭随访护士岗与住院岗位等 7 项非首期门诊演示能力（见[部署指南](guides/deployment.md)）。

- **诊前预问诊与患者通道**：独立预问诊任务（`previsit`）承接患者端自由对话并产出冻结交接包，接诊时绑定并交接给门诊医生；患者经一次性独立通道入口（`/p/previsit`、`/p/results`、`/p/followup`，后两项在 `m1-outpatient` 下关闭）办理对应事项、上传外院资料原件与管理通道同意，详见[诊前补充病史](architecture/outpatient-workflows.md#诊前补充病史)与[患者通道认证](architecture/security-and-reliability.md#患者通道认证)。
- **门诊闭环**：一个 `Encounter` 贯穿诊前预问诊交接、现场挂号、分诊体征、自由问诊（含知情听写）、12 字段结构化病历首版签署与签后线性修订（两阶段病历）、主次诊断确认、独立医技检查预付费放行与报告三态复核（待查看、已查看待复核、已复核，共用唯一阅读器并在完诊时一并复核）、本院药房与国家参考目录外延处方分轨（及无需用药结论）、七项完诊门禁、合并收款与逐分配原路退款及药房发药结案。
- **住院与手术闭环**：涵盖门诊住院证转收与直接入院、床位互斥占床、长期／临时／PRN 医嘱排班与护士校对停嘱、按采血管合管送检、药房集中发药与护士实测给药、三方责任转科、冠脉造影与同台转 PCI（Ad-hoc PCI）及台内基数用药、耗材预留与净差额核实、出区召回清床、不可变病案首页归档、CHS-DRG 3.0 分组推演与医保办模拟核定，以及结算与归档后的关联财务与医保重算。
- **跨时间纵向闭环**：涵盖检查结果闭环（孤儿报告认领、异常随访、外送追踪、逐版核对与逐次放行及闭环回诊）、院后随访照护计划、到期随访工作项与人工触达（`m1-outpatient` 默认演示配置下关闭照护计划、随访工作项与运营台、随访护士岗、患者随访与结果页、长期入组与多包操作以及病理会诊与住院岗位，保留检查结果闭环核心），详见[检验、检查与报告](architecture/examinations-and-reports.md#医生认领异常随访与外送追踪)。
- **专病循证与双层质控**：跨门诊与住院共享确定性临床评分算子、心血管及术后专病医嘱组套与禁忌预筛、三套纯数据专病包（`coronary-cad`、`familial-hypercholesterolemia`、`t2dm-renal-care`）、离线指南专题注册表、按就诊事实版本生成的门诊诊疗建议（通用层判断／补问／缺失信息，专病层鉴别／检查／处置与出处，采纳进入待签批变更草稿），以及不可越权药事安全红线与受审计 `Clinical Override` 双层事中质控。
- **黄金案例体验入口**：全院沙盒的门诊医生与管理员可通过工作台“选择黄金案例”发起两例冠心病评估体验（外院 CTA 显著狭窄／未见明显狭窄）以及一键三维胸部 CT 演示病例（周明远，自动完成影像素材绑定、初诊建档与胸部 CT 平扫出片并直达「检验」页签展示三维 MPR），均支持继续、重新开始或结束演练并在自动交接等待检查时自动快进，详见[冠心病门诊首例](architecture/outpatient-workflows.md#冠心病门诊首例)与[仿真、病例与素材](architecture/simulation.md)。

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
| 跨流程共享边界 | 跨岗位状态机总览、待签批变更与工作面、多目标执行绑定与结构化指令回执、连续办理私稿与逐项原回执恢复 | [临床业务流程](architecture/clinical-workflows.md) |
| 诊前预问诊与患者通道 | 预问诊任务与交接包、独立患者端一次性入口（`/p/previsit`、`/p/results`、`/p/followup`）、通道会话与同意 | [门诊业务流程](architecture/outpatient-workflows.md#诊前补充病史)、[安全与可靠性](architecture/security-and-reliability.md#患者通道认证) |
| 门诊诊疗闭环 | 现场挂号、预问诊交接、冠心病黄金案例体验与同诊修订、院后复诊来源冻结、自由问诊、12 字段病历首版签署与签后修订、诊断、七项完诊门禁与闭环回诊 | [门诊业务流程](architecture/outpatient-workflows.md) |
| 住院与手术闭环 | 登记分床、三方转科、手术六要素与知情同意、同台造影转 PCI、耗材核实、出区清床、病案归档与 DRG 核定 | [住院与手术流程](architecture/inpatient-workflows.md) |
| 处方、医嘱与药事 | 门诊本院／外延处方分轨、住院长临医嘱排班、共享药事安全与受控给药途径、药房发药与护士执行 | [处方、医嘱与药事](architecture/orders-and-pharmacy.md) |
| 检验、检查与报告 | 外院资料原件、四类医技共享内核、门诊预付费放行与取消门禁、住院按采血管合管送检、报告三态与唯一阅读器、检查结果闭环、照护计划与随访工作项 | [检验、检查与报告](architecture/examinations-and-reports.md) |
| 收费、结算与医保 | 门诊多费用合并收款与逐分配原路退款、住院预交金与首次冻结结算、甲乙丙品规医保、DRG 推演与结算后更正 | [收费、结算与医保](architecture/billing-and-insurance.md) |
| 临床决策支持与质控 | 专病风险评估与六项确定性算子、三套纯数据专病包、门诊版本化诊疗建议、专病及术后医嘱组套预筛、离线指南专题、四关口双层质控与 `Clinical Override` | [临床决策支持与质控](architecture/clinical-decision-support.md) |
| CHS-DRG 条件分组 | CHS-DRG 3.0 原程序条件编译、住院输入与冻结规则、离线规则包与独立对照 | [CHS-DRG 条件分组合同](architecture/drg-grouping.md) |

## 相关入口

- 数据来源、合成数据原则、离线参考库与影像／病理素材边界见[数据架构与素材边界](DATA.md)。
- 系统拓扑、FHIR R5 互操作与 Agent 集成边界见[系统架构](ARCHITECTURE.md)。
- 固定冠脉病例跨岗位实操见 [PCI 黄金病例演示](guides/pci-demo.md)。
