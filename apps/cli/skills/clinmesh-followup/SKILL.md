---
name: clinmesh-followup
description: ClinMesh 院后随访工作项与患者通道外发 CLI 工作流：覆盖到期工作项与外发原始问答查询、7 天一次性随访入口签发/换领、随访护士/责任医生认领、人工联系与入口交付计时登记、升级责任医生与人工结案，严守人类本人确认与面对面随访禁自动完成边界。
---

# ClinMesh 随访工作项（Follow-up Work Items）

请先阅读 [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md)。

本 Skill 对应 `longitudinal-care` 模块的随访工作项、外发原始问答记录读写与人工处置命令，适用岗位为 `followup-nurse` 与 `outpatient-doctor`（模块关闭如 `P-01` 时返回 `503 MODULE_DISABLED`）。未接外部通知端口时能力矩阵标明 `patient-channel` 采用人工触达（`outreachMode: 'manual-contact'`）。

## 只读查询（人类与获授权智能体）

`longitudinal.work-item.list`、`longitudinal.work-item.read` 与 `longitudinal.work-item.outreach.list` 为 `mode: 'query'`、`risk: 'read'`、`identities: ['agent', 'human']`，严格受照护团队访问裁决与患者绑定作用域约束。助手会话仅允许读取当前绑定患者的工作项与外发记录，跨患者读取返回 `AGENT_SCOPE_CONFLICT`。外发与原始问答查询绝不返回明文入口令牌或 Cookie。

```bash
clinmesh longitudinal work-item list --patient-id <patient-id>
clinmesh longitudinal work-item read --work-item-id <work-item-id>
clinmesh longitudinal work-item outreach list --work-item-id <work-item-id>
```

## 人类本人处置（禁止智能体代调）

`longitudinal.work-item.claim`、`longitudinal.work-item.record-contact`、`longitudinal.work-item.escalate` 与 `longitudinal.work-item.resolve` 均为 `identities: ['human']`、`mode: 'command'`、`risk: 'write'`，已列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 人类专属硬黑名单，要求提供 `expectedRevision` 与 `--idempotency-key`。签发或换领 7 天一次性患者随访入口（`/p/followup#<token>`）须由有权人类经 `identity.patient-channel.entry.issue`（`{"scopeKind":"followup","scopeId":"<workItemId>"}`，换领立即作废旧入口，患者死亡或计划已终结拒绝签发）完成，同样列入人类专属禁止 Agent Grant 调用。内置助手与全部外部 Agent Capability Grant（含 `sandbox` `evaluation` Grant）均严格禁止调用或提议上述命令（本地预检与服务端均以 `OPERATION_IDENTITY_NOT_ALLOWED` 拒绝；随访护士无临床医嘱或照护计划签批权限）。

- `claim`：随访护士可认领本岗位有权读取或处于单元池中的工作项，并同步写入 `followup-claim` 照护团队记录；门诊医生须已具备该照护计划的个人写权方可认领（仅具单元池读权的非责任医生被拒绝）。
- `record-contact`：登记人工联系是否接通、是否已通知、是否已实际交付入口及交付依据与电话核实摘要，并同事务落盘 `care_outreach_attempt`。未接通或未交付时保持 `pending-contact` 且 `replyDeadlineAt` 为空；仅在已存在有效随访入口且首次实际交付时写入 `deliveredAt` 与 `replyDeadlineAt`，同幂等键重放或后续联系绝不续期。
- `escalate`：将工作项升级给具备该随访主体写权的责任医生，提升至人工升级队列，并将指派与认领权移交升级目标（原认领人非目标岗位时释放旧认领并写入 `longitudinal.work-item.claim-handoff` 审计）；目标医生无该主体写权（含同机构非照护团队或仅具单元池读权）时返回 `403 WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED`，绝不静默扩大照护团队访问范围。
- `resolve`：人工结案须填写 `resolutionKind` 与 `resolutionNote`；面对面随访工作项（`in-person-followup`）尝试自动完成返回 `422 WORK_ITEM_IN_PERSON_REQUIRED`；常规工作项自动完成前须核验随访卡全部必答条目均已有可用答案（部分回复及“记不清/未查”等不可用答案返回 `409 WORK_ITEM_INCOMPLETE_REPLY` 并保持待补答，部分回复中的红旗仍立即升级）。患者已死亡或通道死亡关闭阻断继续交付与自动外发（`409 CARE_PLAN_PATIENT_DECEASED`），全渠道退订阻断自动外发（`409 PATIENT_CHANNEL_OPTED_OUT`）。

```bash
clinmesh longitudinal work-item claim --work-item-id <work-item-id> --input '{"expectedRevision":1}' --idempotency-key <key>
clinmesh longitudinal work-item record-contact --work-item-id <work-item-id> --input '{"expectedRevision":2,"connected":true,"notified":true,"entryDelivered":true,"deliveryChannel":"manual-phone","deliveryBasis":"电话核实本人并发送随访入口","outcome":"entry-delivered"}' --idempotency-key <key>
clinmesh longitudinal work-item escalate --work-item-id <work-item-id> --input '{"expectedRevision":3,"reason":"患者反映轻微出血并询问停药"}' --idempotency-key <key>
clinmesh longitudinal work-item resolve --work-item-id <work-item-id> --input '{"expectedRevision":4,"mode":"manual","resolutionKind":"manual-resolved","resolutionNote":"已完成电话核实并预约门诊复诊"}' --idempotency-key <key>
```
