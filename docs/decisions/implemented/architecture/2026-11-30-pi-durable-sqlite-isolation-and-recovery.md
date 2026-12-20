# Agent Note: `pi-durable` SQLite 独立 WAL 连接隔离、鉴权恢复与批量提交容错

Status: implemented

本文的同文件存储选择适用于 `sandbox`；`live` 文件归属与成套恢复由 [live 会话存储决策](2026-12-10-live-session-store-and-paired-recovery.md)部分取代。本文的短同步提交、异步串行队列、内存共享驱动与关闭所有权继续有效。

## Problem

1. **SQLite 同连接异步事务冲突**：`AgentSessionService` 此前直接复用了主 HIS 的同步 `better-sqlite3` 连接（`options.database.driver`）供 `pi-durable` 的异步 `BetterSqliteAdapter` 使用。由于 `BetterSqliteAdapter.transaction()` 内存在多次 `await` 微任务切换，在挂起间隙主 HIS 发起任何同步 `BEGIN IMMEDIATE` 写事务都会在同一连接上直接触发 `SqliteError: cannot start a transaction within a transaction`；同时在单线程 Node.js 事件循环内，若异步事务持有 WAL 写锁跨 `await` 让出控制权，主 HIS 的同步 `BEGIN IMMEDIATE` 会阻塞整个线程直至 `busy_timeout` 超时并抛出 `SQLITE_BUSY`。
2. **重启/唤醒鉴权与临时绑定断层**：`submitUiBridgeResult` 唤醒前端 UI Bridge 挂起任务前未刷新 `#hisAuthByConversation`；进程重启或内存态 TTL 失效丢失 `#hisAuthByConversation` 或 `EphemeralTurnBinding` 时缺乏统一可恢复错误码，且会话删除/关闭未完整清理内存凭据映射。
3. **非确定性幂等键与批量提交未短路**：`executeHisOperation` 在每笔写请求上拼接随机 `randomUUID()`，导致重试或重放生成新键可能重复开单；`batch_confirm_clinical_orders` 在前置临床提交失败时仍继续尝试执行 `encounter.complete`，且部分失败时仍返回 `isError: false`。

## Decision

1. **文件型 WAL 独立连接隔离与同库挂载**：
   - `ClinMeshDatabase`（[database.ts](../../../../apps/server/src/infrastructure/sqlite/database.ts)）暴露只读 `databasePath` 与 `busyTimeoutMs` 元信息，并导出 `openConfiguredSqliteDriver` 与 `isInMemorySqlitePath`。
   - 文件型 WAL 数据库下，`BetterSqliteAdapter.openForDatabase(database)`（[better-sqlite-adapter.ts](../../../../apps/server/src/infrastructure/agents/better-sqlite-adapter.ts)）打开指向同一 `databasePath` 的独立 `better-sqlite3` 连接（统一开启 `foreign_keys = ON`、`journal_mode = WAL` 与同等 `busy_timeout`），在 `AgentSessionService.close()` 中可靠关闭该独立句柄；`pi_*` 表继续与 HIS 业务表同库可查，满足备份与完整性一致性。
   - 明确 `:memory:` 边界：纯内存库无法跨连接共享，单元测试直接打开 `:memory:` 时显式回退单连接模式（且关闭适配器不关闭主驱动）；服务端启动配置（[config.ts](../../../../apps/server/src/config.ts)）禁止 `CLINMESH_DATABASE_PATH` 使用 `:memory:` / `file::memory:` / `mode=memory`。
   - 为避免单线程 Node.js 事件循环下异步事务持写锁跨 `await` 阻塞主 HIS 同步写事务，同时保持 `SqliteExecutor` 每条 `await tx.run()` / `tx.runCounted()` / `tx.exec()` 立即执行并抛出 SQLite 约束/绑定异常的语义，`BetterSqliteAdapter.transaction()` 对每条写语句及写后读在短同步 `BEGIN IMMEDIATE ... ROLLBACK` 探针中即时回放校验并立即释放锁，待回调成功返回后再以单次无 `await` 的同步 `BEGIN IMMEDIATE ... COMMIT` 原子刷入全部写语句；并发 `close()` 复用同一 `#closePromise` 直至队列排空并关闭独立连接。
2. **唤醒鉴权刷新、结构化可恢复错误与生命周期清理**：
   - 前端 `resolveAgentApproval` 与 `submitAgentUiBridgeResult`（[agent-sessions-api.ts](../../../../apps/web/src/features/assistant/agent-sessions-api.ts)）统一透传 `buildLlmRequestHeaders('assistant')`；服务端 `submitUiBridgeResult` 与 `resolveClinicianApproval`（[agent-session-service.ts](../../../../apps/server/src/modules/agent-runtime/application/agent-session-service.ts)、[agent-session-routes.ts](../../../../apps/server/src/modules/agent-runtime/http/routes.ts)）在向 `pi-durable` 发送唤醒 Signal 前统一刷新 `#hisAuthByConversation`，并在当前无活跃绑定且匹配持久化 Provider 或携带显式 LLM Header 时创建受生命周期托管的 `EphemeralTurnBinding`（唤醒失败或目标已关闭时立即释放，唤醒成功时挂接原 `Submission.wait()` / `Conversation.waitForIdle()` 在本轮结束后释放，避免 FIFO 队列头滞留与密钥残留）。
   - `#hisAuthByConversation` 与 `ClinMeshProviderRegistry.#ephemeralBySession`（[byok-provider-resolver.ts](../../../../apps/server/src/infrastructure/agents/byok-provider-resolver.ts)）统一受 30 分钟默认 TTL 约束，在绑定/读取时惰性清理过期项，并在会话删除（`deleteClinicianSession`）与服务关闭（`close()`）时显式清空。
   - 会话续跑丢失 `#hisAuthByConversation` 或 `EphemeralTurnBinding` 时，统一返回结构化可恢复错误码 `AGENT_AUTH_CONTEXT_EXPIRED`（HTTP `401` / `classifyLlmError` 专用分类），与初始未配置模型的 `LLM_PROVIDER_UNCONFIGURED` 明确区分。
3. **确定性幂等键与批量临床提交容错**：
   - `executeHisOperation`（[agent-his-tools.ts](../../../../apps/server/src/modules/agent-runtime/application/agent-his-tools.ts)）移除随机 UUID 后缀，改为支持并默认使用 `deriveDeterministicIdempotencyKey`（由 `operationId`、无 `approvalId` 时的 `conversationId`/`taskId` 归属域、`approvalId`/`callId`、`stepKey` 与规范化入参摘要确定性派生，严格控制在 `8..128` 字符内），同步覆盖单步写操作、`macro_consultation_ask` 与 `batch_confirm_clinical_orders` 每个子步骤的重放防重，避免顺序 `callId` 跨会话碰撞。
   - `batch_confirm_clinical_orders` 在唤醒分支先清理待确认卡片、检查 `completedBatches[approvalId]` 重放缓存与审批信号（超时/拒绝），再校验鉴权上下文并执行临床提交；任一前置步骤失败时自动短路跳过 `encounter.complete`，返回结构化 `status: 'succeeded' | 'partial_failed' | 'failed'`、`skippedCount` 与逐项回执，且只要 `failedCount > 0` 必须返回 `isError: true`。

## Alternatives considered

- **将 `pi_*` 拆分为独立的第二份 SQLite 文件**：会破坏既有工作区单文件备份/恢复一致性及 `pi-durable-agents.test.ts` 的同库挂载校验。
- **独立连接仍全程在 `callback` 入口执行 `BEGIN IMMEDIATE`**：实测在单线程 Node.js 上会与主 HIS 同步 `BEGIN IMMEDIATE` 触发事件循环自死锁，阻塞满 `busy_timeout` 后抛出 `SQLITE_BUSY`。
- **继续保留 `executeHisOperation` 随机 UUID 幂等键**：无法抵御审批唤醒重放或单步工具重试造成的重复开单。

## Consequences

- 文件型 WAL 场景下 `pi-durable` 异步事务与主 HIS 同步事务并发交错零 `cannot start a transaction within a transaction` 与零 `SQLITE_BUSY` 阻塞，且不增加第二份数据库文件。
- 批量提交部分失败不再静默吞错或误触发完诊，审批超时在重启后也不会残留过期确认卡片。
- `BetterSqliteAdapter.transaction()` 在单条 `await tx.run()` 即时校验并回滚探针，避免未执行语句提前 resolve 破坏回调内 `try/catch` 语义，同时全程不跨 `await` 持有 SQLite 写锁；仅要求同表写入遵循 `BetterSqliteAdapter` 单写者串行队列（`pi_*` 表不被主 HIS 连接写入）。
