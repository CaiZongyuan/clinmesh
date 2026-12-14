# Agent Note: 诊前原答与待采信事实的事务边界

Status: implemented

## Problem

患者在接诊前可能中途离开，也可能在医生接诊时提交。红旗需要及时送达，接诊不能等待问答结束。患者的陈述还需要在临床采信前保留出处和不确定性。

## Decision

[门诊采集服务](../../../../apps/server/src/modules/outpatient/application/previsit.ts)在患者通道的同步事务中分别审计原答和登记。按会话及版本处理重放，每轮保存题卡与原答，按概念登记本院自报事实。接诊事务关闭待答卡并绑定当前挂号。跨日提醒记录接收岗位，再经本人事项查询复核当下排班。详见[门诊合同](../../../architecture/outpatient-workflows.md#诊前补充病史)。

[诊前线索](../../../../apps/server/src/modules/outpatient/domain/previsit-facts.ts)从绑定会话的逐轮原答重建。局部更正保留原题、轮次与新说法。患者核对、医生摘要和接诊提示共享当前仍有依据的线索，各自选择合适的表述。

## Alternatives considered

按摘要前缀判断会随措辞变化漏掉相同线索，整段撤回会误删与更正无关的病史。只在提交整份问卷时写入会丢失中途离开的回答，也会延误红旗。复用直入命令会给采集主体额外的建诊能力。按患者聚合所有挂号的问卷会使不同就诊相互串答。

## Consequences

重签后旧凭据失效，已登记的陈述仍按原会话追溯。分诊和值班岗位看到提醒不取得额外病例权限。[合成集成测试](../../../../apps/server/tests/previsit-intake.test.ts)覆盖版本竞争、红旗、采信前隔离、回滚和恢复。
