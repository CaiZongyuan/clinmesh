# Agent Note: 患者通道授权与会话分离

Status: implemented

## Problem

入口兑换只证明持有单事项凭据。患者可能同时持有多个入口，退订必须立即阻止该患者所有通道的自动外发。恢复备份要吊销凭据，同时保留退订事实。

## Decision

[身份模块](../../../../apps/server/src/modules/identity/application/patient-channel-service.ts)在工作区和轮次内按患者维护[权威状态](../../../../apps/server/drizzle/0169_patient-channel-consent.sql)。尚无记录等价于版本零、待确认。显式授权要求依据标识和当前版本，退订保留依据。关闭后禁止恢复授权。命令在同一事务内更新状态、FHIR 投影、历史和审计。系统主体授权仅在绑定具体请求的同步调用期间有效。

## Alternatives considered

按会话保存同意会使一个入口的退订无法覆盖其他入口。按计划撤回则混淆通道授权与临床签批。仅在入队时读取授权会遗漏排队期间发生的退订。

## Consequences

外发调用方须在自己的写事务内调用 `assertAutomaticOutbound` 复核当前状态。备份恢复保留授权版本，失效会话无法重放退订。[集成测试](../../../../apps/server/tests/w4-11a-patient-channel.test.ts)覆盖兑换、并发退订、旧版本冲突、审计失败回滚及恢复。
