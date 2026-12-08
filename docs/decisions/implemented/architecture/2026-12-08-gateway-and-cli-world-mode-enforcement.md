# Agent Note: 服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截

Status: implemented

## Problem

在完成[写操作身份收紧、四步请求网关拦截与评测授权迁移](2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)及[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)之后，服务端网关、上下文接口与 `clinmesh` CLI 之间存在三项缺口：

1. **服务端身份网关未从持久化工作区读取真实世界**：`IdentityService` 构造参数 `currentWorld` 默认回退为硬编码的 `'sandbox'`，未读取 SQLite `workspace.world_mode`，导致服务端请求网关、Grant 签发、令牌状态判定与异步任务复检未与持久化工作区世界直接绑定。
2. **上下文接口未向客户端暴露当前世界与顶层授权用途**：`GET /api/auth/context`（及 `POST /api/auth/role`）未返回 `worldMode`，`GET /api/agent/v1/context` 未在顶层返回 `worldMode` 与 `purpose`，使 CLI 无法在发起业务请求前可靠获知当前工作区世界与授权用途。
3. **CLI 缺少本地世界与身份前置拦截**：`apps/cli` 在执行 `hisOperationCatalog` 操作前直接发送业务 HTTP 请求，未依据上下文中的 `worldMode`、`purpose` 与授权清单对照操作目录元数据在本地拦截不允许的世界或身份，造成无效业务请求穿透至服务端。

本决策由 [Issue #712](https://github.com/CaiZongyuan/clinmesh/issues/712) 交付。

## Decision

衔接[写操作身份收紧、四步请求网关拦截与评测授权迁移](2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)的四步网关规则与[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)的 `workspace.world_mode` 持久化基线，在契约、服务端身份层、CLI 运行时与 Skills 中同步落地三项变更（现行合同归[Agent 接入与能力边界](../../../architecture/agent-integration.md)）：

1. **服务端网关直接读取 `workspace.world_mode`（热路径零额外查询）**：
   - [workspace-repository.ts](../../../../apps/server/src/infrastructure/sqlite/workspace-repository.ts) 的 `resolveWorkspaceRoleResources()` 在原有单条 SQL 语句中同步查询 `workspace.world_mode` 并返回 `worldMode`（遇到缺少 `world_mode` 列的 pre-0135 旧库按缺失列错误回退为 `'sandbox'`，不使用 `PRAGMA` 探测）。
   - [identity-service.ts](../../../../apps/server/src/modules/identity/application/identity-service.ts) 移除默认 `'sandbox'` 成员字段，改为仅在测试显式注入 `options.currentWorld` 时覆盖，常规运行路径统一由 `workspace.world_mode` 驱动：人类请求经 `resolveSessionContext()` 复用同次查询的 `worldMode`，智能体请求经 `#resolveValidatedAgentToken()` 复用既有 `getWorkspaceState()` 的 `worldMode`，Grant 签发、`#agentGrant()`、`#doctorTaskContextStatus()` 与合成账号种子亦全部读取真实 `workspace.world_mode`。
   - [identity-repository.ts](../../../../apps/server/src/modules/identity/infra/identity-repository.ts) 的 `isActorContextAuthorized()` 将 `currentWorld` 设为必填参数，消除底层仓库的静默 `'sandbox'` 回退。
2. **上下文契约与接口扩展**：
   - 在 [his.ts](../../../../packages/contracts/src/his.ts) 导出共享 `worldModeSchema`（`'sandbox' | 'live'`，并由 [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 复用），`sessionContextSchema` 增加 `worldMode` 字段，服务端 `ResolvedSessionContext`（[ports.ts](../../../../apps/server/src/modules/identity/ports.ts)）强制返回必填 `worldMode`，覆盖 `GET /api/auth/context` 与 `POST /api/auth/role`。
   - 在 [agent.ts](../../../../packages/contracts/src/agent.ts) 的严格契约 `agentCapabilityContextSchema` 顶层新增必填 `worldMode` 与 `purpose`（并保留 `grant.purpose`，通过 `.superRefine` 强制 `purpose === grant.purpose`），由 `GET /api/agent/v1/context` 同步返回。
3. **CLI 本地世界与身份前置拦截（与服务端同规则、退出码 3）**：
   - [cli.ts](../../../../apps/cli/src/cli.ts) 与 [runtime.ts](../../../../apps/cli/src/runtime.ts) 在执行任何 `hisOperationCatalog` 操作前先读取受信上下文（人类模式请求 `GET /api/auth/context` 并以必填 `worldMode` 校验，智能体模式请求 `GET /api/agent/v1/context` 并以 `agentCapabilityContextSchema` 校验；上下文缺失 `worldMode` 时以退出码 `8` 协议错误 fail-closed）。
   - 纯策略函数 `assertCliOperationPolicy()` 在本地按与服务端网关一致的规则判定，两个世界共用同一套规则：若 `operation.worlds` 不含当前 `worldMode`，本地拒绝且不发出业务 HTTP 请求，输出 `type: 'authorization'`、`code: 'OPERATION_WORLD_NOT_ALLOWED'`、`outcome: 'definitely_not_sent'`、退出码 `3`；若 `operation.identities` 不含 CLI 当前身份（`'human'` 或 `'agent'`），其中 `'agent'` 仅在同时满足 `purpose === 'evaluation'`、`worldMode === 'sandbox'`、`operation.identities.includes('human')` 且操作在 `grant.operationIds` 清单内时放行，否则本地拒绝且不发出业务 HTTP 请求，输出 `type: 'authorization'`、`code: 'OPERATION_IDENTITY_NOT_ALLOWED'`、`outcome: 'definitely_not_sent'`、退出码 `3`；在 `'live'` 世界下，`evaluation` 授权对所有操作均在本地按 `OPERATION_IDENTITY_NOT_ALLOWED` 拒绝（纵深叠加服务端令牌校验层的 `401 AGENT_TOKEN_INVALID`）。
   - 同步更新 `apps/cli/skills/clinmesh-*` 运行时 Skills，声明上下文 `worldMode` / `purpose` 字段与 CLI 本地前置拦截退出码 `3` 语义，并由 `apps/cli/tests/skill-commands.test.ts` 守卫防漂移。

## Alternatives considered

- **在 `IdentityService` 构造阶段一次性读取并缓存 `workspace.world_mode`**：虽然省去后续读取，但在单库多工作区或测试切换工作区世界时容易产生内存缓存漂移；将 `workspace.world_mode` 直接合并进既有单条 SQL（`resolveWorkspaceRoleResources` 与 `getWorkspaceState`）既保证零额外 SQL 查询，又始终反映数据库真实值。
- **在 `createHttpExecutor` 而非 `cli.ts` 执行本地世界与身份拦截**：会与低层 HTTP 请求编解码器耦合，且导致需要额外向下传递 CLI 认证模式与上下文读取器；将上下文读取与 `assertCliOperationPolicy` 置于 `cli.ts` 的操作执行入口、由 `runtime.ts` 提供统一 `readContext` 实现，使高危 `--yes` 确认与输入 schema 校验先于网络上下文读取短路，同时确保所有业务执行路径在发业务请求前必经同一本地门禁。
- **在 `sessionContextSchema` 中将 `worldMode` 设为必填并批量改写全部 Web 单元夹具**：前端测试夹具大量直接构造 `SessionContext` 桩对象；沿用 `actor.actorKind` 的渐进兼容约定，在共享 `sessionContextSchema` 保持 `worldMode` 可选校验，而在服务端 `ResolvedSessionContext` 与 CLI `cliSessionContextSchema` 强制必填，既不引入无关前端测试噪音，又保证服务端输出与 CLI 消费端均严格 fail-closed。

## Consequences

- 服务端请求网关、Grant 签发、令牌校验与异步复检统一以持久化 `workspace.world_mode` 为真相源，热路径零新增 SQLite 查询与零 `PRAGMA`；测试仍可通过直接修改库内 `workspace.world_mode` 或显式注入 `currentWorld` 覆盖 `'live'` 分支。
- `GET /api/auth/context`、`POST /api/auth/role` 与 `GET /api/agent/v1/context` 均显式携带当前 `worldMode`，智能体上下文同时在顶层与 `grant` 内暴露一致的 `purpose`。
- `clinmesh` CLI 在 `sandbox` 与测试注入的 `live` 世界下对世界不开放或身份不允许的操作在本地短路拦截（退出码 `3`、`definitely_not_sent`），避免无效业务 HTTP 请求发送至服务端，错误码与服务端网关保持完全一致。
