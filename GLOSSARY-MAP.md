# 领域词汇表上下文地图（Glossary Map）

ClinMesh 将统一领域语言拆分为四个边界清晰的上下文，避免医院临床概念、数据资产治理机制、仿真评测机制与系统智能体实现互相污染。讨论具体概念时先定位所属上下文，再阅读对应词汇表。

## 上下文目录

- [医院业务域（Clinical HIS）](./docs/glossaries/clinical-his/GLOSSARY.md)：中国公立医院的纯临床与院务业务概念，涵盖人员岗位、业务动作与授权策略、患者就诊、诊断质控、医技检查、处方医嘱、药房发药、收费医保、DRG 与库存；不含技术框架或仿真实现词汇。
- [数据资产与治理域（Data Assets & Governance）](./docs/glossaries/data-governance/GLOSSARY.md)：托管数据资产目录、数据契约、加工血缘、可复现摄取配方、参考目录与医院配置包、运行环境装配、只读外部病例来源、分析型湖仓、多模态素材与离仓分发边界。
- [仿真与评测域（Simulation & Evaluation）](./docs/glossaries/simulation/GLOSSARY.md)：可重复模拟医院运行环境、数据世代隔离、黄金病例与病例包、病例隐藏真值、虚拟患者扮演、结果快照、素材绑定及受测智能体边界。
- [系统与智能体协作域（System & Agent Collaboration）](./docs/glossaries/system-agent/GLOSSARY.md)：身份认证与受审计参与者、受控命令与回执语义、FHIR 只读互操作与审计链、多空间临床智能体协同与生成式展示产物模型，以及机器可校验业务本体与文档门户投影模型。

## 上下文关系

- **Data Assets & Governance → Clinical HIS**：数据资产域的 **Reference Data Package** 与 **Hospital Configuration Pack** 决定医院启用的目录、组织、政策与 **Knowledge Package**；**Clinical Lakehouse** 与医院日常事务运行事实物理隔离，绝不反向覆盖临床记录。
- **Data Assets & Governance → Simulation**：数据资产域通过 **Data Ingestion Recipe** 与 **Data Contract** 将经 **De-identification Attestation** 校验的 **Case Source**、**Imaging Asset**、**Slide Asset** 与 **Environment Bundle** 供给仿真域制作并验证 **Golden Case** 与 **Case Pack**，并通过 **Artifact Remote** 承担离仓分发，全程留存 **Data Lineage**。
- **Simulation → Clinical HIS**：仿真域的 **Golden Case** 与 **Patient Persona** 在特定 **Workspace** 与 **Epoch** 中物化进入医院业务域的 **Case Run**、**Patient Identity**、**Registration** 与 **Encounter**；**External History** 保持只读，**Hidden Fact** 仅经 **Reveal Policy** 驱动合规的 **Consultation Record** 与医技检查后转化为可见临床事实，**Case Truth** 永不进入医院业务域公开视图。
- **System & Agent → Clinical HIS**：系统与智能体域的 **Command**、**Operation Surface** 与 **Clinician Assistant** 通过 **Implementation Binding** 实现或触发医院业务域的 **Business Action**、**Automation** 与 **Authorization Policy**，并通过 **FHIR Projection**、**Provenance** 与 **Audit Event** 输出标准互操作与追溯记录。
- **System & Agent ↔ Simulation**：**Actor**、**Agent Capability Grant**、**Action Trace** 与 **Clinician Assistant** 均绑定特定 **Workspace**、**Epoch** 与 **Scenario Run**，遵循统一的 **Reveal Policy**；**Evaluation Subject** 在独立 **Epoch** 中复用同一 **Operation Surface** 与 **Virtual Patient** 完成评测闭环。
- **System & Agent → Data Assets & Governance**：**Clinician Assistant** 与受控探索适配层通过 **Data Catalog**、**Asset Manifest** 与 **Data Contract** 发现并查询 **Data Asset**；**Clinical Playbook** 严格区分于 **Data Ingestion Recipe**，**Assistant Artifact** 严格区分于 **Dataset Package**，一切临床写入仍由 **Command** 网关独占。
- **Ontology Suite → 全域**：**Ontology Suite** 以与实现解耦的形式沉淀医院业务域语义，经独立的 **Implementation Binding** 映射代码锚点，并按 **Public Manifest** 白名单投影至公开交互式文档门户。
