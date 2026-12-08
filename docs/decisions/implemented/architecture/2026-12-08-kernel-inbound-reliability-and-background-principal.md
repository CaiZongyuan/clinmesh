# Agent Note: 内核入站可靠性管线、死信二进制保留清扫与后台系统主体

Status: implemented

## Problem

在 11 类医院集成窄能力端口投入使用后，6 类异步入站通道（`patient-encounter-feed`、`service-request-feed`、`diagnostic-report-feed`、`critical-alert-status`、`patient-channel`、`external-clinical-write`）需要统一的持久游标、心跳超时观测、序号缺口自动补拉、故障死信隔离与受控运维恢复，同时必须确保原始入站报文绝不进入业务 SQLite、日志或遥测 Span，且后台入站写入经受控系统主体留存审计。

## Decision

衔接[系统主体边界与管理员报告更正](2026-12-08-system-principals-and-admin-report-correction.md)与[OpenTelemetry 全链路埋点、11 类窄端口统一遥测与独立 /metrics 监听](2026-12-08-opentelemetry-instrumentation-and-metrics-listener.md)，在 L0 内核落地 [inbound-reliability.ts](../../../../apps/server/src/kernel/inbound-reliability.ts) 与数据库迁移 [0141_inbound-reliability-and-system-background.sql](../../../../apps/server/drizzle/0141_inbound-reliability-and-system-background.sql)：

1. **非权威运行态表与 `BlobStorePort` 原文隔离**：
   - 新增内核自有表 `inbound_feed_cursor`（记录订阅状态、游标令牌、已处理最大序号、最近心跳时间、缺口范围与补拉状态）与 `inbound_dead_letter`（记录失败分类、脱敏摘要、报文 `payload_sha256`、`payload_blob_ref`、保留截止时间 `retain_until` 与处置审计），并在 [table-ownership.ts](../../../../apps/server/src/kernel/table-ownership.ts) 登记为 `kernel` 独占表。
   - 失败原始报文二进制字节仅通过 `BlobStorePort` 写入 `inbound-dead-letters/` 前缀，绝不存入 SQLite、日志、Span 或 HTTP 响应；`patient-encounter-feed` 缺省报文编号由载荷 SHA-256 前缀派生，绝不拼接外部患者号等 PII，未知异常摘要仅记录 `safeTelemetryErrorType` / `safeTelemetryErrorCode` 而不透传原始 `error.message`。
   - 保留清扫任务（`sweepExpiredDeadLetterPayloads`）在删除过期二进制文件前复核内存引用计数 `#inFlightBlobRefCounts` 与数据库 `retain_until <= now`，删除文件后清空 `payload_blob_ref` 同时永久保留死信元数据与 `payload_sha256`，并二次校验后再清扫孤儿文件。
2. **后台系统主体与并发安全的重试／补拉治理**：
   - 在 [system-principals.ts](../../../../apps/server/src/modules/identity/domain/system-principals.ts) 将 `actor-system-background`（`roleCode: 'system-background'`）纳入 `WORKSPACE_SYSTEM_PRINCIPALS` 并通过迁移回填全部既有工作区，与医技系统主体共同承担入站管线分派的受控命令执行。
   - 对外暴露 5 项目录操作：`inbound.sources.list`、`inbound.dead-letters.list`（只读查询，单条 `LEFT JOIN ... GROUP BY` 聚合待处理死信数并施加硬 `LIMIT` 上限）、`inbound.backfill.trigger`、`inbound.dead-letter.retry`（管理员人类或受控系统主体，显式拒绝 Agent，前置校验活动工作区与运行态，具备同源补拉内存互斥与 `status = 'open' -> 'retrying'` 原子抢占；外部 `fetchById` / `pullEvents` 异常统一捕获并走 `requeued` 回退至 `open`、累加 `attempt_count` 与顺延 `retain_until`）以及 `inbound.dead-letter.discard`（`high-risk-write`，列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，仅人类管理员确认执行）。
   - `pollSource` 将 `autoBackfillGaps` 透传至 `ingestRawMessage` 避免二次缺口补拉；状态流实体水位缓存 `#statusEntityWatermarks` 实行 10,000 条有界容量淘汰；`getPortSyncStatuses` 强制要求显式 `(workspaceId, epoch)` 作用域并回填能力矩阵 `syncStatus`。

## Alternatives considered

- **将死信原始报文直接以 TEXT/BLOB 存于 SQLite**：会迅速膨胀业务事务库体积并导致临床原文随备份和查询扩散，难以执行独立的 30 天到期物理清扫；交由 `BlobStorePort` 隔离存储并仅在 SQLite 保存哈希与引用可兼顾合规与崩溃恢复。
- **在死信重试失败或外部回查抛错时直接向上抛异常**：会导致死信行停留在 `retrying` 状态且不递增尝试次数；在重试管线内统一捕获外部端口异常并原子提交 `requeued` 事务（或提交异常时回滚为 `open`）可彻底消除卡死风险。

## Consequences

- 6 类异步入站通道拥有一致的游标断点续传、心跳中断检测、缺口补拉与死信隔离能力，能力矩阵可按工作区与 Epoch 实时反映端口 `syncStatus`（`ok` / `interrupted`）。
- 30 天保留期届满或备份恢复缺失原文后，死信重试仍可按 `sourceId` 权威回查或序号范围补拉自动恢复，同时保持零 PII 与零原文进入数据库和可观测性通道。
