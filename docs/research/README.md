# 研究索引

研究记录保存外部法规标准、公开数据集与版权边界的一手核验结果。它们记录核验时的外部证据范围，不代表当前产品合同或实施授权；现行产品合同见 [系统架构](../ARCHITECTURE.md)，正式需求见 [Issue 规则](../engineering/agents/issue-tracker.md)，设计取舍见 [Agent Notes](../decisions/README.md)。结论已吸收或未采用的外部系统拆解与过渡调研直接删除，由 Git 历史保留原文，不另存到本地只读 `references/`。

## 临床指南与循证质控

- [常规与高敏肌钙蛋白用于排除 NSTEMI：指南间隔、条件与互换性核验](2026-11-30-troponin-rule-out-conventional-vs-hs.md)
- [医生诊疗建议的权威指南来源、国内官方许可与冠心病资料核验](2026-10-13-clinical-recommendation-guidelines.md)
- [LLM-Wiki 主题知识层与住院指南取证评估](2026-11-02-llm-wiki-for-inpatient-guidelines.md)
- [PCI 支架类别与尺寸核对（离线评估夹具）](topics/pci-stent.md)
- [对比剂与肾功能风险（离线评估夹具）](topics/contrast-kidney.md)
- [通用门诊病历缺项的官方依据与适用边界](2026-10-15-outpatient-record-quality-rules.md)

## DRG、病案编码与支付边界

- [CHS-DRG 3.0 官方规则、OpenDRG 资料包与完整条件核验](2026-10-25-drg-condition-verification.md)
- [PCI 演示环境完整 DRG 包与耗材证据边界核验](2026-10-27-pci-drg-demo-enablement.md)
- [住院病案首页、编码目录与召回边界研究](2026-10-20-inpatient-record-coding-and-recall.md)
- [中国 HIS 门诊与住院的支付共享边界](2026-10-29-his-outpatient-inpatient-payment-boundaries.md)

## 目标架构基线对标（2026-12）

- [FHIR 平台与开源 HIS/EMR 架构对标：Medplum、HAPI FHIR、OpenMRS 3、Bahmni、OpenEMR](2026-12-06-fhir-platforms-and-open-source-his-benchmark.md)
- [临床互操作标准与院内集成方式：SMART App Launch、CDS Hooks、R5 Subscriptions、HL7 v2、IHE、WS/T 447/500](2026-12-06-clinical-interoperability-and-hospital-integration.md)
- [持久化执行与细粒度授权：DBOS、Restate、Temporal、OpenFGA、SpiceDB、Cedar](2026-12-06-durable-execution-and-fine-grained-authorization.md)
- [SQLite 生产化与可观测性：WAL 并发、Litestream、库内加密、OpenTelemetry 与 LLM 链路追踪](2026-12-06-sqlite-production-and-observability.md)
- [AI 与语音私有化部署：vLLM、SGLang、Qwen3、PaddleOCR、FunASR、CosyVoice](2026-12-06-on-prem-ai-and-voice-deployment.md)
- [临床智能体评测基准与患者端轻量前端：MedAgentBench、HealthBench、τ-bench、Preact](2026-12-06-clinical-agent-benchmarks-and-patient-frontend.md)

## 合成数据、模型来源与专病蓝图

- [合成医院数据来源、病例真值揭示与参考映射研究](synthetic-hospital-data-sources.md)
- [UK Biobank Data Showcase 的用途与访问边界](2026-10-26-uk-biobank-data-showcase.md)
- [Synthea 患者生成的 macOS 兼容性核验](2026-10-13-synthea-macos-compatibility.md)
- [参考项目评估与采用边界](architecture-reference-decisions.md)
- [dsh-our-free-model：模型来源、架构与使用边界](2026-10-26-dsh-our-free-model.md)
- [专病智能体全景调研与建设蓝图](2026-11-10-disease-specific-agent-blueprint.md)
- [国内外专病智能体调研：行业实践、数据治理与标准化架构](2026-11-17-disease-specific-agents-survey.md)
- [CPG-on-FHIR、CDS Hooks、CardX、mCODE 与专病包的对齐调研](2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md)
- [PathJX 病理阅片系统的接入面核验](2026-11-19-pathjx-integration-surface.md)
