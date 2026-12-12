# Agent Note: 无浏览器场景的事件驱动临床起草

Status: proposed

## Problem

诊前资料、跨日异常报告与随访事件到达时，医生页面可能未打开。门诊和住院医生的持久草稿、签批和执行绑定由[统一待签批变更决策](../../implemented/architecture/2026-12-06-unified-clinical-changeset-and-surface-projection.md)拥有，不以浏览器在线为前提保存，也不等同于自动消费上述事件。

## Proposal

由后台事件触发资料预处理与异步起草，记录来源版本指纹，供医生返回工作面时核对。事件本身不构成临床签批授权。

## Alternatives considered

依赖标签页租约唤醒页面工具无法覆盖离线期间的事件；后台直接生效则绕过个人责任。

## Acceptance criteria

浏览器离线时能形成持久建议且正式事实不变；来源变化后阻断过期提案盲签，保留医生手改。

## Risks

重复投递与跨日来源变更可能产生重复或失效的建议。
