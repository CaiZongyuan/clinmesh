# Agent Note: 外部报告线性修订链、患者级总账与跨期病灶定锚

Status: implemented

## Problem

院内入站诊断报告与外院上传资料需在不覆写原版的前提下维护线性修订撤回链，并支持跨就诊患者级事实总账、`DocumentReference` 与医生确认的跨期病灶定锚。

## Decision

在 `clinical-evidence` 新增两张权威表，落地外部报告修订链与病灶定锚：

1. **外部报告与入站映射**：迁移 [0142_external-report-receipt-and-finding-link.sql](../../../../apps/server/drizzle/0142_external-report-receipt-and-finding-link.sql) 新增 `external_report_receipt`，按 `(ingestion_channel, source_system, filler_report_no, source_revision)` 判重（缺修订号以含状态的规范化 SHA-256 代入），经模块作用域 `FhirRepository` 写入 `DiagnosticReport`/`Observation`/`DocumentReference`。修订、更正、补充与撤回各追加回执与版本且原版不可覆写；乱序晚到与 `cancelled`/`unknown` 审计确认不入链；孤儿队列仅限 `diagnostic-report-feed`。[clinical-evidence/module.ts](../../../../apps/server/src/modules/clinical-evidence/module.ts) 将 `diagnostic-report-feed` 接入内核入站管线并将内容冲突映射为 `idempotency-conflict` 死信。
2. **患者级总账与病灶定锚**：总账支持 `outpatient`/`inpatient`/`patient`/`care-plan`/`diagnostic-closure` 五类主体，遇 `entered-in-error` 立即撤销旧事实。`clinical_finding_link` 以表达式唯一索引保证同对 `Observation` 至多一条 `active` 定锚、改判同事务置旧为 `superseded`。入账与病灶写／撤均列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`。

衔接关系：衔接[拆出 L2 `clinical-evidence`](2026-12-08-clinical-evidence-extraction-and-zero-transition-exceptions.md)、[系统主体原语与报告更正](2026-12-08-system-principals-and-admin-report-correction.md)与[内核入站可靠性管线](2026-12-08-kernel-inbound-reliability-and-background-principal.md)，落实[院内集成协议边界与入站可靠性契约](../../proposed/architecture/2026-12-06-hospital-integration-protocol-boundary-and-inbound-reliability.md)的不可覆写修订链与撤回条款。

### 医院申请与回执关联

无院内医技的 P-02、P-03 由纵向照护订阅医院申请。申请以工作区、Epoch、患者、申请来源和医院单号确定身份，经患者映射与职工有效岗位校验后，按本地岗位组织建立无原就诊的责任和 Task。申请完成不代表报告已复核，撤销只取消未回责任，已回报告仍需复核。

报告仍由临床证据入账。[0167](../../../../apps/server/drizzle/0167_external-report-placer.sql) 保留医院单号，缺失时保持空值。HIS 与 LIS 可使用不同的来源名，只有同工作区、Epoch、患者及医院单号下唯一可证的外部申请可自动关联。报告先到时，申请入账事务仅补链尚未关联的回执，保留原始报告版本。缺号或歧义留在孤儿队列。

## Alternatives considered

- **覆写原版报告或允许分叉**：破坏临床回溯与撤回审计，已否决。
- **开放智能体病灶写定锚或外院进孤儿队列**：混淆临床责任边界并污染孤儿队列，已否决。

## Consequences

- 院内外报告以线性不可覆写修订链与冲突死信汇入患者级总账，跨期病灶定锚严格由执业医生本人确认。
