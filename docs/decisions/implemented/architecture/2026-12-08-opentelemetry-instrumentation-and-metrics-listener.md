# Agent Note: OpenTelemetry 全链路埋点、11 类窄端口统一遥测与独立 /metrics 监听

Status: implemented

## Problem

在 11 类医院集成窄端口与模块化单体装配完成后，单机部署运维仍缺少标准化、低基数且零敏感泄漏的可观测性基础设施：

1. **核心边界缺少统一链路追踪与结构化日志关联**：HTTP 请求、`CommandExecutor`、`SqliteUnitOfWork`、`OutboxDispatcher`、入站可靠性管线、11 类窄端口与 `agent-runtime` 推理/工具调用缺少共享的 OpenTelemetry Span 与 Pino `trace_id`/`span_id` 关联。
2. **临床正文与凭据存在误入遥测风险**：如果没有强制属性白名单与脱敏模式，病历正文、提示词、模型输出、死信原始负载、错误消息、API Key、Agent Token 与一次性激活码可能随追踪或日志外泄。
3. **指标暴露边界需要与主业务端口隔离**：Prometheus `/metrics` 不应挂在主业务端口（含 SPA 回退路由）上被公网或业务入口误触，而应通过独立回环监听器提供采集并在关停或异常时安全收口。

## Decision

落地白名单脱敏 OTel 追踪、11 类窄端口统一遥测与独立 `/metrics` 回环监听：

1. **集中白名单常量与多层脱敏**：
   - 新增 [telemetry-attributes.ts](../../../../apps/server/src/kernel/telemetry-attributes.ts) 与 [telemetry.ts](../../../../apps/server/src/kernel/telemetry.ts)，将所有 OpenTelemetry Span 属性、Span 名称、Pino 日志字段与 GenAI 语义属性集中在单一模块。
   - `filterAllowlistedSpanAttributes` 与 `filterAllowlistedLogFields` 严格丢弃白名单外键与嵌套对象；绝不记录原始 `error.message`、堆栈、异常事件、提示词、模型输出、临床正文或死信报文；`SECRET_LIKE_PATTERN` 覆盖 `Bearer`/`Basic`、`sk-`、`AIza`、JWT、`cma_`（Agent Token）与 `cmact_`（一次性职工激活码），`PINO_REDACT_PATHS` 同步脱敏 `activationCode` 等敏感路径。
   - OTLP 导出默认关闭，仅在显式配置时开启，避免未配置采集器时产生外发请求或启动噪音。
2. **11 类窄端口在 `PortRegistry` 注册边界零侵入统一包裹**：
   - 在 [capability-ports.ts](../../../../apps/server/src/kernel/capability-ports.ts) 与 [module-host.ts](../../../../apps/server/src/kernel/module-host.ts) 中，通过 `PortRegistry` 的 `transformOnRegister` 回调调用 `instrumentCapabilityPortByToken`，统一覆盖全部 11 类标准窄端口（含内置提供方、外部参考适配器与未接入占位），自动注入 `clinmesh.port.key`、`clinmesh.port.provider`、`clinmesh.port.reliability` 与 `capabilityBindings` 中的 `clinmesh.port.access_level`。
   - `clinical-evidence` 模块不再在注册前提前无 `accessLevel` 包装 `external-evidence-source`，确保 11/11 端口均经同一注册边界透传 `accessLevel` 且零重复包裹。
3. **独立 `/metrics` 回环监听与安全关停顺序**：
   - 主业务 Hono 应用（即使挂载 `webRoot` SPA 回退）对 `/metrics` 与 `/metrics/*` 确定返回 `404`；[server.ts](../../../../apps/server/src/server.ts) 提供 `startMetricsServer` 默认绑定 `127.0.0.1`，仅响应 `GET /metrics` 输出 Prometheus 文本指标（包含 HTTP、命令、SQLite 事务与 WAL 字节数、Outbox 积压、11 类窄端口、入站管线与 Agent 指标，并对 `outbox_event` 计数行执行 Zod 校验）。
   - [index.ts](../../../../apps/server/src/index.ts) 为 `metricsServer` 注册 `'error'` 监听触发优雅关闭并在退出时关闭 `metricsServer`；`runtime.ts` 在正常关停与启动失败回滚两条路径中均先解除 `telemetry.setRuntimeMetricsCollector(undefined)` 再执行 `database.close()`，防止关停竞态查询已关闭数据库。

衔接关系：衔接[ModuleHost 三阶段装配](2026-12-08-module-host-three-phase-assembly.md)（扩展 `PortRegistry.transformOnRegister`）、[11 类窄端口契约与协议边界门禁](2026-12-08-eleven-narrow-ports-contracts-and-protocol-boundary-gate.md)与[内核入站可靠性管线](2026-12-08-kernel-inbound-reliability-and-background-principal.md)，落实[live 单节点运行基线](../../proposed/architecture/2026-12-06-live-single-node-operations-and-on-prem-ai.md)的可观测性埋点基线。

## Alternatives considered

- **在每个窄端口实现类内部手工编写埋点与 `accessLevel` 透传**：11 类端口各有内置、未接入与外部适配器三套实现，手工埋点容易遗漏 `accessLevel` 或出现内外双重包裹；统一收口到 `PortRegistry` 注册边界能够实现单点治理与全覆盖门禁验证。
- **将 `/metrics` 直接挂载到主业务 HTTP 端口并靠反向代理屏蔽**：一旦部署漏配反代规则即会暴露运行指标，且容易与 SPA fallback 冲突；采用独立回环端口监听器并将主端口 `/metrics*` 固定返回 `404` 更符合最小暴露面原则。

## Consequences

- 全链路 9 类核心 Span 与结构化日志均满足 100% 白名单约束与零敏感正文/密钥泄漏，Prometheus 指标通过独立回环端口安全暴露。
- 任何新增或替换的窄端口外部适配器经 `ModuleHost` 装配后自动获得一致的追踪、日志与指标采集，无需修改适配器代码。
