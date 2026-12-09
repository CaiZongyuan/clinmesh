# Agent Note: 内核入站可靠性管线、死信二进制保留清扫与后台系统主体

Status: implemented

## Problem

6 类异步院内入站端口需要统一的游标断点续传、心跳中断告警、序号缺口补拉、单条死信隔离与 30 天二进制原文物理清扫，且原文与外部患者标识严禁进入业务 SQLite、日志或遥测通道。

## Decision

在 L0 内核落地统一入站可靠性管线、30 天原文清扫与后台系统主体：

1. **非权威表与原文隔离**：通过 [inbound-reliability.ts](../../../../apps/server/src/kernel/inbound-reliability.ts) 与迁移 [0141](../../../../apps/server/drizzle/0141_inbound-reliability-and-system-background.sql)、[0144](../../../../apps/server/drizzle/0144_inbound-processed-message.sql) 新增 `kernel` 独占非权威表 `inbound_feed_cursor`、`inbound_dead_letter`、`inbound_status_watermark` 与 `inbound_processed_message`（均入 `NON_AUTHORITATIVE_STATE_TABLES`）；失败原文仅存于 `BlobStorePort`，到期清扫先校验内存引用计数与 `retain_until <= now` 后删文件再清引用、保留元数据与 `payload_sha256`；入站判重先核对已处理指纹（同序号异载荷转冲突死信），补拉仅沿已确认连续序号推进，丢弃与在途重试互斥，遥测仅输出外部标识指纹，零 PII 与零原文外泄。
2. **后台系统主体与并发安全治理**：将 `actor-system-background` 纳入 `WORKSPACE_SYSTEM_PRINCIPALS` 并通过迁移与 `live-init` 统一初始化；提供 5 项入站运维操作（`inbound.dead-letter.discard` 纳入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`），死信重试经 `status = 'open'` 原子抢占并在外部回查失败时回退 `open` 顺延保留期，同源补拉具备内存互斥；入站同步状态实时接入能力矩阵与前端壳层告警横幅，全生命周期桥接 OpenTelemetry。

衔接关系：衔接[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)、[系统主体原语与报告更正](2026-12-08-system-principals-and-admin-report-correction.md)、[11 类窄端口契约与协议边界门禁](2026-12-08-eleven-narrow-ports-contracts-and-protocol-boundary-gate.md)、[外部报告线性修订链](2026-12-08-external-report-ingestion-and-finding-link.md)与[OpenTelemetry 遥测](2026-12-08-opentelemetry-instrumentation-and-metrics-listener.md)，落实[院内集成协议边界与入站可靠性契约](../../proposed/architecture/2026-12-06-hospital-integration-protocol-boundary-and-inbound-reliability.md)的入站可靠性条款。

## Alternatives considered

- **将死信原文直接存入 SQLite**：导致业务库膨胀且原文随备份扩散，难以独立物理清扫，已否决。
- **死信外部回查抛错直接上抛**：会使记录永久滞留 `retrying`，统一捕获并回退 `open` 累加尝试次数以消除卡死。

## Consequences

- 6 类异步入站通道具备一致的断点续传、补拉、死信恢复与同步中断可观测性，同时守住零 PII 与零原文入库底线。
