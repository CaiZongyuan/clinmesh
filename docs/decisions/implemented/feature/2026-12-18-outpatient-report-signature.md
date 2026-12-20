# Agent Note: 门诊报告按版本查看并在签署时一并复核

Status: implemented

## Problem

[完诊策略](2026-08-25-encounter-completion-policy.md)原先只检查报告是否已经复核。医生查看了报告却没有其他待签内容时，还要另行逐份确认，且不同入口对查看与复核的解释不一致。

## Decision

沿用[同次门诊的查看事实](../architecture/2026-12-14-same-visit-review.md)，责任医生成功打开当前报告版本才记查看。检验、功能检查、影像与病理共用版本判定、客观整理和诊疗回顾。医生在签批时确认报告版本，或在[完诊核对](../../../architecture/outpatient-workflows.md#主接诊责任与七项完诊门禁)中签署剩余报告。完诊与医技复核共享事务，失败时全部回滚。保留在途交接、完诊后闭环和住院授权边界。

## Alternatives considered

打开即正式复核会把浏览误作临床决定。保留逐份确认会让医生面对两组不同的签署入口。把复核放在完诊前单独提交会在完诊受阻时留下部分复核记录。

## Consequences

新版本需要重新查看。查询和助手不能替医生记录查看。完诊回执列出新建的复核事实，重放原回执不会重复写入。临床草稿仍须由医生签署或明确放弃。验证见[四类报告与完诊回滚测试](../../../../apps/server/tests/outpatient-signing-order-gate-http.test.ts)。
