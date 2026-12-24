# Agent Note: 统一待签批变更、执行绑定与工作面原位签批

Status: implemented

## Problem

医生与助手分别维护草稿时，转交容易丢失手改，聊天审批也无法呈现同次诊疗的开单前提。医院外部写入不能随本地事务回滚，整批重发又可能重复开单。

## Decision

门诊与住院医生工作面共用同一份服务端待签批变更。后台事件如何触发起草另见[异步起草提案](../../proposed/architecture/2026-12-06-event-driven-offline-clinical-drafting.md)。助手只写建议层，医生在中栏采纳、修改，在底部选组并以本人身份签批。[照护团队与工作面](2026-12-06-context-adaptive-workbench-and-care-team-responsibility.md)决定谁能接续处理，不转移既有签名。

- 部分取代[双轨审批决策](2026-11-30-clinician-assistant-approval-and-risk-tier.md)的审批卡挂起执行临床写入路径和[前后端协作提案](../../proposed/architecture/2026-11-28-clinician-assistant-ui-sdk-park-bridge.md)的页面提交路径。保留目录单一风险分级、[页面辅助与非临床审批](2026-12-10-assistant-proposals-and-human-page-responsibility.md)；[第 ② 档操作提议](2026-12-09-clinical-proposal-and-tier2-agent-action-proposals.md)不授予签批权。
- 部分取代[批量草稿决策](2026-11-10-clinical-batch-draft-and-receipt-recovery.md)：门诊推荐批量确认已退役，同类检查开立整组原子；取消、重试仍逐项核验原回执。
- 冻结签批选择与执行绑定，按临床顺序逐组推进。内部组以事务保证原子性，组间用[回执与提交前栅栏](2026-12-09-clinical-changeset-execution-recovery-and-builtin-assistant-delegation.md)恢复；[外部写入与结构化指令](2026-12-09-external-clinical-write-reconciliation-and-structured-directives.md)不冒充本院执行事实。

## Alternatives considered

整批包进一个本地事务无法撤销对端写入；自动冲销已成功的组又会代替医生作出新的临床决定。检查逐项部分提交则使整组改稿重签有重复开单风险。

## Consequences

失败即停，已提交组保持不变；[下游退回](2026-12-11-downstream-return-and-resubmission.md)与执行失败分开处理。预演复用真实命令但占用写锁，降级与恢复边界见[临床工作流](../../../architecture/clinical-workflows.md)。
