# Agent Note: 服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截

Status: implemented

## Problem

在完成[写操作身份收紧、四步请求网关拦截与评测授权迁移](2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)、[系统主体原语、三医技系统主体落库与管理员报告更正归属](2026-12-08-system-principals-and-admin-report-correction.md)及[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)之后，服务端网关、上下文接口与 `clinmesh` CLI 之间存在三项缺口：

1. **服务端身份网关未从持久化工作区读取真实世界**：`IdentityService` 构造参数 `currentWorld` 默认回退为硬编码的 `'sandbox'`，未读取 SQLite `workspace.world_mode`，导致服务端请求网关、Grant 签发、令牌状态判定与异步任务复检未与持久化工作区世界直接绑定。
2. **上下文接口未向客户端暴露当前世界与顶层授权用途**：`GET /api/auth/context`（及 `POST /api/auth/role`）未返回 `worldMode`，`GET /api/agent/v1/context` 未在顶层返回 `worldMode` 与 `purpose`，使 CLI 无法在发起业务请求前可靠获知当前工作区世界与授权用途。
3. **CLI 缺少本地世界、授权清单与身份前置拦截**：`apps/cli` 在执行 `hisOperationCatalog` 操作前直接发送业务 HTTP 请求，未依据上下文中的 `worldMode`、`purpose` 与 `grant.operationIds` 对照操作目录元数据按与服务端网关一致的顺序在本地预检，造成无效业务请求穿透至服务端。

本决策由 [Issue #712](https://github.com/CaiZongyuan/clinmesh/issues/712) 交付。

## Decision

部分取代[写操作身份收紧、四步请求网关拦截与评测授权迁移](2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)中关于服务端网关当前世界默认硬编码 `'sandbox'` 及 CLI 不做本地预检的表述，并衔接[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)、[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)的 `workspace.world_mode` 持久化基线及[系统主体原语、三医技系统主体落库与管理员报告更正归属](2026-12-08-system-principals-and-admin-report-correction.md)的 `human`／`agent`／`system` 三类主体边界，在契约、服务端身份层、CLI 运行时与 Skills 中同步落地三项变更（现行合同归[Agent 接入与能力边界](../../../architecture/agent-integration.md)）：

1. **服务端网关直接读取 `workspace.world_mode`（热路径零额外查询）**：
   - [workspace-repository.ts](../../../../apps/server/src/infrastructure/sqlite/workspace-repository.ts) 的 `resolveWorkspaceRoleResources()` 在原有单条 SQL 语句中同步查询 `workspace.world_mode` 并返回 `worldMode`（遇到缺少 `world_mode` 列的 pre-0135 旧库以 `/no such column:\s*(?:workspace\.)?world_mode/i` 捕获缺失列错误回退为 `'sandbox'`，不使用 `PRAGMA` 探测，且全程经 Zod 校验无 `as` 断言）。
   - [identity-service.ts](../../../../apps/server/src/modules/identity/application/identity-service.ts) 移除默认 `'sandbox'` 回退，将 `#resolveWorldMode(workspaceWorldMode)` 收紧为仅在测试显式注入 `options.currentWorld` 时覆盖，常规运行路径统一由 `workspace.world_mode` 驱动：人类请求经 `resolveSessionContext()` 复用同次查询的 `worldMode`，智能体请求经 `#resolveValidatedAgentToken()` 复用既有 `getWorkspaceState()` 的 `worldMode`（缺失工作区行时直接抛出 `AGENT_TOKEN_INVALID`），Grant 签发、`#agentGrant()`、`#doctorTaskContextStatus()` 与合成账号种子亦全部基于真实 `workspace.world_mode` 且缺失工作区时 fail-closed。
   - [identity-repository.ts](../../../../apps/server/src/modules/identity/infra/identity-repository.ts) 的 `isActorContextAuthorized()` 将 `currentWorld` 设为必填参数，消除底层仓库的静默 `'sandbox'` 回退。
2. **上下文契约与接口扩展**：
   - 在 [his.ts](../../../../packages/contracts/src/his.ts) 导出共享 `worldModeSchema`（`'sandbox' | 'live'`，由 [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 复用）及严格响应契约 `sessionContextResponseSchema`（`sessionContextSchema.extend({ worldMode: worldModeSchema })`）；`sessionContextSchema` 保留可选 `worldMode` 以兼容既有前端桩对象，服务端 `ResolvedSessionContext`（[ports.ts](../../../../apps/server/src/modules/identity/ports.ts)）强制返回必填 `worldMode`，覆盖 `GET /api/auth/context` 与 `POST /api/auth/role`。
   - 在 [agent.ts](../../../../packages/contracts/src/agent.ts) 的严格契约 `agentCapabilityContextSchema` 顶层新增必填 `worldMode` 与 `purpose`（并保留 `grant.purpose`，通过 `.superRefine` 强制 `purpose === grant.purpose`），由 `GET /api/agent/v1/context` 同步返回。
3. **CLI 本地三步前置拦截（与服务端四步网关前三步完全同序、退出码 3）**：
   - [cli.ts](../../../../apps/cli/src/cli.ts) 与 [runtime.ts](../../../../apps/cli/src/runtime.ts) 在执行任何 `hisOperationCatalog` 操作前先读取受信上下文（人类模式请求 `GET /api/auth/context` 并经共享 `sessionContextResponseSchema` 校验，智能体模式请求 `GET /api/agent/v1/context` 并经 `agentCapabilityContextSchema` 校验；`context show` 与操作预检在响应结构不合法或缺失 `worldMode` 时统一以退出码 `8` 协议错误 fail-closed；预检上下文请求本身作为只读读取，遇 `401` 返回退出码 `3` `authentication`、遇网络异常返回退出码 `4` `definitely_not_sent`，不误报写操作 `ambiguous` 退出码 `7`）。
   - 纯策略函数 `assertCliOperationPolicy()` 实现于无 Node 依赖的 [operation-policy.ts](../../../../apps/cli/src/operation-policy.ts) 并由 [cli.ts](../../../../apps/cli/src/cli.ts) 重导出，在本地按与服务端四步网关前三步完全一致的固定顺序判定（两个世界共用同一套规则），任一步拒绝均不发出业务 HTTP 请求并输出 `type: 'authorization'`、`outcome: 'definitely_not_sent'`、`retryable: false` 与退出码 `3`：
     - **第 1 步（世界）**：`operation.worlds` 不含当前 `worldMode` → `OPERATION_WORLD_NOT_ALLOWED`；
     - **第 2 步（授权清单，仅智能体模式）**：`operation.id` 不在 `grant.operationIds` 内 → `OPERATION_NOT_ALLOWED`；
     - **第 3 步（身份／`sandbox` 评测授权）**：人类模式要求 `operation.identities.includes('human')`；智能体模式要求不在非 `sandbox` 世界使用 `evaluation` 授权，且满足 `operation.identities.includes('agent')` 或同时满足 `purpose === 'evaluation'`、`worldMode === 'sandbox'` 与 `operation.identities.includes('human')`，否则返回 `OPERATION_IDENTITY_NOT_ALLOWED`（`system`-only 操作对人类与智能体一律拒绝）。
   - 同步更新全部 8 份非只读 `apps/cli/skills/clinmesh-*` 运行时 Skills，声明上下文 `worldMode` / `purpose` 字段与 CLI 本地三步前置拦截（退出码 `3`）语义，并由 `apps/cli/tests/skill-commands.test.ts` 守卫防漂移。

## Alternatives considered

- **在 `IdentityService` 构造阶段一次性读取并缓存 `workspace.world_mode`**：虽然省去后续读取，但在单库多工作区或测试切换工作区世界时容易产生内存缓存漂移；将 `workspace.world_mode` 直接合并进既有单条 SQL（`resolveWorkspaceRoleResources` 与 `getWorkspaceState`）既保证零额外 SQL 查询，又始终反映数据库真实值。
- **在 CLI 本地预检中跳过第 2 步授权清单校验、直接把清单外写操作归为 `OPERATION_IDENTITY_NOT_ALLOWED`**：会导致清单外调用在 CLI 本地与服务端网关（第 2 步返回 `OPERATION_NOT_ALLOWED`）出现错误码分裂，并放任清单外只读请求穿透到服务端；保持与服务端网关完全一致的“世界 → 授权清单 → 身份／`sandbox` 评测授权”三步顺序可确保端到端错误码严格统一。
- **在 `sessionContextSchema` 中直接将 `worldMode` 设为必填并批量改写全部前端测试桩**：前端单元测试大量直接构造 `SessionContext` 桩对象；沿用 `actor.actorKind` 的渐进兼容约定并在 `@clinmesh/contracts/his` 导出共享 `sessionContextResponseSchema` 供 CLI 与严格消费者复用，既避免无关前端测试噪音，又保证服务端输出与 CLI 消费端均严格 fail-closed。

## Consequences

- 服务端请求网关、Grant 签发、令牌校验与异步复检统一以持久化 `workspace.world_mode` 为真相源，热路径零新增 SQLite 查询与零 `PRAGMA`；pre-0135 缺列旧库在只读回退路径下安全回退 `'sandbox'`，测试仍可通过直接更新 `workspace.world_mode` 或显式注入 `currentWorld` 覆盖 `'live'` 分支。
- `GET /api/auth/context`、`POST /api/auth/role` 与 `GET /api/agent/v1/context` 均显式携带当前 `worldMode`，智能体上下文同时在顶层与 `grant` 内暴露一致的 `purpose`。
- `clinmesh` CLI 在 `sandbox` 与测试注入的 `live` 世界下按“世界 → 授权清单 → 身份／`sandbox` 评测授权”顺序本地短路拦截（退出码 `3`、`definitely_not_sent`），避免无效业务 HTTP 请求发送至服务端，错误码与服务端四步网关严格一致。
