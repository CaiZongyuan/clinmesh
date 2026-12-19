# Agent Note: 诊前原答与待采信事实的事务边界

Status: implemented

## Problem

患者在接诊前可能中途离开，也可能在医生接诊时提交。接诊不能等待问答结束，已经确认的原话必须可追溯。

## Decision

[门诊采集服务](../../../../apps/server/src/modules/outpatient/application/previsit.ts)在同步事务中分别用患者和系统身份登记原话及整理结果。

[预问诊会话](2026-12-18-previsit-agent.md)在同一任务内记录事实和更正，交出后按版本读取。

全院沙盒自动预问诊的开场取自授权角色卡，后续患者回复只使用患者可见信息。接诊终止后台模拟。

[患者通道](../../../../packages/contracts/src/patient-channel.ts)按页面校验会话，写入时复核版本。

## Alternatives considered

按摘要前缀判断会随措辞变化漏掉相同线索，整段撤回会误删与更正无关的病史。只在提交整份问卷时写入会丢失中途离开的回答，也会延误红旗。复用直入命令会给采集主体额外的建诊能力。按患者聚合所有挂号的问卷会使不同就诊相互串答。

## Consequences

重签后旧凭据失效，已登记的陈述仍按原会话追溯。
