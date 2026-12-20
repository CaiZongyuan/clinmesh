# Agent Note: Agent SSE 增量投影、语音限流护栏与开发反思边界

Status: implemented

## Problem

> 注：本记录第 3 节与备选方案第 3 项关于 `NODE_ENV=production` 以只读 SQLite 模式保留 `resolveDevReflection`／`/api/agents/dev-reflections*` 路由的条款，已由[生产构建剥离开发期工具、产物隔离门禁与内置助手及 BYOK 模型用量统一记账](2026-12-08-prod-dev-tools-stripping-and-assistant-usage-ledger.md)部分取代（现行生产构建彻底剥离 `agent-dev-reflection.ts` 与前端反思页面，生产运行模式卸载反思路由并返回 `404`；开发与测试环境的脱敏、路径校验与配额规则继续有效）。

在完成前端对话状态单一真源（`#626`）后，服务端与前后端边界仍存在三类性能与安全收敛缺口：

1. **高频 SSE 全量投影与窗口倒挂**：`pi-durable` 流式刷新周期为 `40ms`（25 Hz），原有 `watchClinicianSession` 在每次 tick 顺序读取 6–7 份持久化文档并整包序列化历史消息与 `previewHtml`，建连路由还额外预执行一次 `getClinicianSession` 造成双次全量投影；同时 `watch`（最新 90–180 条）与 `GET`（正序最老 500 条）存在窗口口径倒挂，且 `watch` 仅挂载内置 `pi.*` 文档，懒创建的自定义 `ClinMesh*Doc` 无法被 `watchDoc` 直接订阅。
2. **语音端口缺乏并发与分级速率护栏**：`WS /api/voice/stt` 与 `POST /api/voice/tts` 仅有单帧大小与总时长限制，缺少按 `actor.actorId` 与全局维度的并发上限、空闲连接回收以及区分控制帧与 PCM 音频流的分级速率限制；若将限流配置嵌套在 `config.voice` 下，无服务端 `BAILIAN_TOKEN` 的 BYOK-only 实例还会静默丢失限流。
3. **开发反思探针环境边界与脱敏漏洞**：`agent-dev-reflection.ts` 的 `cookie:` 正则遇分号截断会导致后续 `better-auth.session_token` 明文落盘，`index.jsonl`、SQLite `dev_reflect_friction` 与 watchdog fallback 路径存在漏脱敏，生产环境可通过 `resolveDevReflection` 写盘，测试环境可能污染真实仓库 `.dev-reflections/`，且缺少路径/符号链接校验、磁盘配额、删会话清理与宿主机绝对路径隐藏。

## Decision

1. **前后端联动 SSE 增量投影与最新 500 条窗口统一**：
   - 在 [`packages/contracts/src/agent-sessions.ts`](../../../../packages/contracts/src/agent-sessions.ts) 中为 `agentSessionSseEventSchema` 引入带单调递增序号 `seq` 的 `snapshot`、`live-delta`、`status-patch` 事件，同步更新 [`apps/docs/src/components/sandbox/demo-api-runtime.ts`](../../../../apps/docs/src/components/sandbox/demo-api-runtime.ts) 的 `emitSnapshot`、`subscribeSession` 与 `DemoEventSource`。
   - 在 [`apps/server/src/modules/agent-runtime/application/agent-session-service.ts`](../../../../apps/server/src/modules/agent-runtime/application/agent-session-service.ts) 与 [`apps/server/src/modules/agent-runtime/http/routes.ts`](../../../../apps/server/src/modules/agent-runtime/http/routes.ts) 中新增 `assertClinicianSessionAccess` 消除建连双次投影；将 `GET`（`#buildDetail`）、`watchClinicianSession`、`#resolveCompletedWidget` 等统一为“最新 500 条”倒序取最新再正序还原口径；建连前先挂载同步 `harness.observeCommits()` 维护 6 份自定义 `ClinMesh*Doc` 内存缓存，40ms 流式期间零 SQLite 读盘仅发 `live-delta`（携带当前流式消息及最多受 `live.tools` 影响的 1–2 条已提交消息），自定义文档变更零读盘发 `status-patch`，结构变更或轮次结束／压缩／分叉／重置／模型调用快照落库时下发权威 `snapshot`。
   - 在 [`apps/web/src/features/assistant/agent-sessions-api.ts`](../../../../apps/web/src/features/assistant/agent-sessions-api.ts) 中导出纯函数 `applyAgentSessionSseEvent`，并在 `subscribeAgentSessionEvents` 中校验连续 `seq`，遇断层、解析失败或断线重连自动触发 `getAgentSession` 权威回补。
2. **无条件挂载的语音分层限流器**：
   - 新增 [`apps/server/src/infrastructure/voice/voice-rate-limiter.ts`](../../../../apps/server/src/infrastructure/voice/voice-rate-limiter.ts)，将 `voiceLimits` 无条件直接挂载在 `ServerConfig`（不依赖 `hasVoiceConfig`）并挂于共享 `VoiceService.limiter`，同时保护 `POST /api/voice/tts` 与 `WS /api/voice/stt`（含 BYOK-only 环境）。
   - `WS /api/voice/stt` 绑定 `actor.actorId` 实施单用户（默认 2）与全局（默认 16）并发限制、`429` + `Retry-After` 握手拒绝、幂等释放守卫、空闲连接超时，以及区分 JSON 控制帧与二进制 PCM 音频带宽（`>= 64 KB/s`）/ 帧率（`>= 60 fps` 兼容 48kHz/96kHz `ScriptProcessorNode`）的双层令牌桶；`POST /api/voice/tts` 同步执行单用户（`>= 2`）/ 全局并发与速率限制，通过扩展 `VoiceServiceError` 返回 `429` + `Retry-After` 与标准 `{ error: { code, correlationId, message } }` JSON 信封。
3. **开发反思探针环境边界、全链路脱敏与配额**：
   - 在 [`apps/server/src/modules/agent-runtime/application/agent-dev-reflection.ts`](../../../../apps/server/src/modules/agent-runtime/application/agent-dev-reflection.ts) 中以 SQLite `ClinMeshDevReflectionsDoc` 为唯一持久真源：本地 `development` 默认开启 `.dev-reflections/` 导出，`production` 默认彻底禁写盘（除非显式设置 `CLINMESH_DEV_REFLECTION=1`，禁写盘时 `resolveDevReflection({ action: 'save' })` 仅更新 SQLite 状态并返回 `savedPath: null`），`NODE_ENV=test` 默认拒绝写入真实仓库根目录 `.dev-reflections/`。
   - 修复多段 `Cookie` / `Set-Cookie` 截断并补齐 `Authorization`/`Proxy-Authorization`、ClinMesh 自定义认证头、JSON 凭据、JWT 与常见云密钥脱敏，统一覆盖 Markdown、`index.jsonl`、SQLite 工具落库、watchdog fallback 及 `affectedTools`/`topErrorCode`；增加严格 `datePrefix` 校验、`realpath`/`lstat` 符号链接边界、默认文件数/单文件大小/`index.jsonl` 配额轮转、删会话 `clearConversation` 清理，并在 `listDevReflections` 中仅返回非空逻辑标识（`'.dev-reflections'` 或 `'disabled'`）。

## Alternatives considered

- **继续使用 `watchDoc` 监听自定义 `ClinMesh*Doc`**：`pi-durable` 的 `watchDoc` / `observeDoc` 在懒创建文档尚不存在时返回 `undefined`，无法感知首次创建的审批或 UI Bridge 文档；改用同步 `harness.observeCommits()` 可零读盘可靠捕获创建、更新与销毁。
- **在服务端将 40ms 进度刷新节流至 250ms 以减少 SSE 字节数**：会牺牲流式打字与 GenUI 渐进预览顺滑度；改用轻量 `live-delta` 增量帧同时兼顾 25 Hz 实时流畅与常数级带宽。
- **在 `NODE_ENV=production` 调用 `resolveDevReflection({ action: 'save' })` 时直接返回 `403`**：会阻断开发者在生产只读环境确认保留记录并一键复制 Markdown；改为仅落 SQLite 并返回 `savedPath: null` 既守住零写盘红线又不破坏使用闭环。

## Consequences

- **性能收益**：长会话（20+ 轮含 GenUI / Artifact）在 40ms 流式期间不再随历史长度线性放大 SSE 负载，建连消除双次全量投影，`watch` 与 `GET` 对齐最新 500 条窗口不再截断或倒挂。
- **安全与稳定性**：BYOK-only 与服务端托管语音实例均受到一致的并发、空闲与分级速率保护；开发反思在生产环境默认零写盘、在测试环境默认不污染仓库根目录，全链路凭据零明文泄露。
- **测试覆盖**：新增 `apps/web/src/features/assistant/agent-sessions-api.test.ts`、`apps/server/tests/agent-dev-reflection.test.ts`，并扩展 `apps/server/tests/pi-durable-agents.test.ts`、`apps/server/tests/voice-service.test.ts` 与 `apps/docs/src/components/sandbox/demo-api-runtime.test.ts`。
