# Agent Note: 职工工作区失效通知按消费位置续传

Status: implemented

## Problem

命令、异步处理和业务时钟可在另一会话变更门诊工作面。浏览器既不能收到未提交或已撤权的病例，也不能因重新取数丢掉医生本地输入。

## Decision

[工作区流](../../../../apps/server/src/http/workspace-events-handler.ts) 在命令提交、outbox 确认完成和时钟提交后记录最多 256 条易失信封。`GET /api/his/v1/workspace/events` 要求职工会话与显式岗位头，按 NDJSON 逐帧读取。业务帧仅含查询族、主体编号与修订号；控制游标用进程随机密钥绑定会话、工作区、Epoch、操作者和岗位。每次拉取重新解析身份并按当前主体读权限筛选，包括补发。

[门诊订阅](../../../../apps/web/src/features/outpatient/workspace-events.ts) 只在完整帧通过校验后推进 `Last-Event-ID`。初次连接、超窗、跨域或重启按当前范围失效查询，由 TanStack Query 读取权威状态。游标不参与业务并发控制。

## Alternatives considered

原生 EventSource 不能带请求级岗位头。持久化消息副本会引入第二套保留期和清除义务，且不能代替读取时的访问裁决。

## Consequences

慢读者不阻塞提交，断线超过窗口需要重新查询。该通道仅用于单进程工作面的刷新，不提供跨实例投递或审计保证。
