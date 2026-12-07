# Agent Note: 评测授权用途持久化、发放校验、令牌解耦与审计追溯

Status: implemented

## Problem

在完成操作目录按世界（`worlds`）与允许主体身份（`identities`）显式声明后，临床辅助模式后续需要将直接写病历、医嘱、处方与费用等临床写操作逐步收紧为仅 `human` 执行，而自动化评测智能体仍须在 `sandbox` 环境下完成端到端 HIS 诊疗流程。既有的 `Agent Capability Grant` 与命令审计机制存在四个缺口：

1. **授权缺少用途区分与发放期世界／身份校验**：`agent_capability_grant` 表未记录授权用途，服务端在发放 Grant 时仅核验操作 ID 是否存在于 `hisOperationCatalog` 及岗位是否匹配，无法区分临床辅助（`assist`）与仿真评测（`evaluation`）两类授权，也未对照当前世界拦截跨世界操作或越权身份操作。
2. **`GET /api/agent/v1/context` 令牌校验与清单首项操作强耦合**：`IdentityService.getAgentCapabilityContext` 依赖 `authenticateAgentToken(token, grant.operationIds[0])` 校验令牌有效性，把令牌存活检查与具体操作鉴权混在一起；一旦 `evaluation` 授权在非 `sandbox` 环境下失效，令牌校验若未复用统一 Grant 状态评估，就会出现 `/api/agent/v1/grants` 显示 `invalidated` 而 `/api/agent/v1/context` 仍放行的状态分歧。
3. **异步授权复检未感知世界、用途与操作身份**：`IdentityRepository.isActorContextAuthorized` 仅检查 Grant 记录、allowlist 与岗位，未同步校验当前世界、授权用途及操作的 `worlds` 与 `identities`，且在遇到 `workspace_actor.kind = 'system'` 记录时缺乏安全判定，每次调用还重复线性重建两份操作目录索引。
4. **命令回执、审计日志与 FHIR 追溯缺失 `agentGrantId`**：`command_receipt`、`audit_log`、FHIR R5 `AuditEvent` / `Provenance` 以及 `command.receipt.get` 均未记录触发该命令的授权 ID，事后无法按记录回查该次执行属于 `assist` 还是 `evaluation` 授权。

本决策由 [Issue #697](https://github.com/CaiZongyuan/clinmesh/issues/697) 交付。

## Decision

在保持[Agent Native HIS CLI 决策](2026-08-31-agent-native-his-cli.md)确立的单岗位 Grant、一次性令牌、SHA-256 哈希存储与真实智能体 `workspace_actor` 身份基线不变的前提下，落地评测授权基础设施、发放校验、令牌解耦与审计追溯闭环（现行接口与授权合同归[Agent 接入与能力边界](../../../architecture/agent-integration.md)）：

1. **数据库 `0133` 迁移与审计哈希链向后兼容**：新增 `apps/server/drizzle/0133_agent-grant-purpose.sql`，为 `agent_capability_grant` 增加 `purpose TEXT NOT NULL DEFAULT 'assist' CHECK (purpose IN ('assist', 'evaluation'))`（存量行自动回填为 `'assist'`），并为 `command_receipt` 与 `audit_log` 增加可空 `agent_grant_id TEXT` 列。`apps/server/src/kernel/command-executor.ts` 仅在携带非空 `agentGrantId` 的新审计行上将该字段纳入 `currentHash` 哈希负载，不重算既有历史审计链；读写 `command_receipt` 与 `audit_log` 默认直写／直查 `0133+` 列，仅在捕获 SQLite 缺列错误时进入旧库兼容回退分支（热路径零 `PRAGMA` 开销，旧库升级后无需缓存失效即可直接走 `0133+` 路径，且在列缺失却传入 `agentGrantId` 时显式抛错）。
2. **授权用途契约、发放期世界／身份校验与 3 个新 403 错误码**：`packages/contracts/src/agent.ts` 新增 `agentCapabilityGrantPurposeSchema`（`'assist' | 'evaluation'`），`createAgentCapabilityGrantInputSchema` 默认 `purpose: 'assist'`，并在 Grant 创建、列表与上下文响应中输出 `purpose`。`apps/server/src/modules/identity/domain/accounts.ts` 新增 3 个 403 `IdentityError` 错误码：`EVALUATION_GRANT_NOT_ALLOWED`、`OPERATION_WORLD_NOT_ALLOWED` 与 `OPERATION_IDENTITY_NOT_ALLOWED`。`IdentityService.createAgentCapabilityGrant` 依据注入的当前世界 `currentWorld`（W0 默认 `'sandbox'`）依次校验：`evaluation` 授权仅允许在 `sandbox` 发放；清单中任一操作的 `worlds` 不包含当前世界时拒绝；`assist` 授权要求清单内每个操作的 `identities` 包含 `'agent'`；仅 `sandbox` 中的 `evaluation` 授权允许包含仅 `human` 操作（仍拒绝仅 `system` 操作）。
3. **令牌校验与操作鉴权解耦并统一 Grant 状态评估**：`apps/server/src/modules/identity/application/identity-service.ts` 将 `GET /api/agent/v1/context` 的令牌核验从 `authenticateAgentToken(token, grant.operationIds[0])` 解耦为独立的 `#resolveValidatedAgentToken`，直接复用 `evaluateAgentGrantStatus(...)` 判定撤销、过期、Client 禁用、Epoch/Scenario Run 变更、岗位停用、Catalog hash 或策略版本漂移，以及非 `sandbox` 下的 `evaluation` 授权失效（统一在 `/api/agent/v1/grants` 标为 `'invalidated'` 并在 `/api/agent/v1/context` 返回 401 `AGENT_TOKEN_INVALID`），校验通过后返回包含 `grant.purpose` 的上下文。
4. **异步授权复检对齐与操作目录索引缓存**：`apps/server/src/modules/identity/domain/accounts.ts` 提供模块级（默认目录）与 `WeakMap`（自定义目录）缓存的 `getOperationCatalogIndex` / `resolveIndexedOperation`；`apps/server/src/modules/identity/infra/identity-repository.ts` 的 `isActorContextAuthorized` 复用该索引同步核验当前世界、Grant `purpose` 以及操作的 `worlds`、`identities` 与 `roles`，并对 `workspace_actor.kind = 'system'` 安全返回 `false` 而非抛出校验异常。
5. **命令回执、审计与 FHIR R5 追溯及 CLI `--purpose` 参数**：`ActorContext` 透传可选 `agentGrantId`，经智能体授权执行的命令由共享 `CommandExecutor` 原子写入 `command_receipt.agent_grant_id` 与 `audit_log.agent_grant_id`，并在 FHIR R5 `AuditEvent`（`agent[0]`，`requestor: true`）与 `Provenance`（`agent[0]`）的智能体条目上附加扩展 `https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id`，审计主体始终为已认证智能体自身（不伪造或替代为人类主体）；`command.receipt.get`（`packages/contracts/src/his-operations-runtime.ts`、`apps/server/src/kernel/audit-query.ts`）返回 `agentGrantId`。`apps/cli/src/cli.ts` 的 `agent grant create` 新增 `--purpose <assist|evaluation>`（选项直接派生自 `agentCapabilityGrantPurposeSchema.options`，默认 `assist`）并在文本与 JSON 输出中展示 `purpose`。
6. **与既有提案及后续演进的明确边界**：本决策仅落地评测授权持久化、发放校验、令牌解耦、异步复检与审计追溯；`hisOperationCatalog` 既有写／草稿操作收紧为仅 `human`、请求网关四步统一拦截以及存量集成测试与运行时 Skills 迁移随后由[写操作身份收紧、四步请求网关拦截与评测授权迁移](2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)交付；工作区持久化 `worldMode` 切窗及 `/api/agent/v1/context` 暴露 `worldMode` 归后续 W1-6；更广泛的统一临床变更集、Saga 编排与表面投影仍保持于[统一临床变更集与操作面投影提案](../../proposed/architecture/2026-12-06-unified-clinical-changeset-and-surface-projection.md)的 `proposed` 状态。

## Alternatives considered

- **在 `hisOperationCatalog` 中维护按世界区分的第二份身份名单（如 `sandboxIdentities` / `liveIdentities`）**：会在操作目录中引入重复真相源，且无法在运行时区分同一 `sandbox` 内“临床辅助智能体”与“端到端评测智能体”的权限边界；改为操作保持单一 `identities` 定义，由 `sandbox` 专属 `evaluation` Grant 承载评测例外。
- **在 `evaluation` 模式下让评测智能体以人类 `workspace_actor` 身份执行命令**：虽可直接绕过未来仅 `human` 操作限制，但会破坏审计不可抵赖性，使业务事实、FHIR `AuditEvent` 与 `Provenance` 无法分辨真实医务人员与评测智能体；改为保留智能体自身为审计主体，并通过 `agent_grant_id` 扩展与回执列实现用途可回查。
- **保留 `GET /api/agent/v1/context` 借用 `operationIds[0]` 调用 `authenticateAgentToken`**：会使只读上下文查询隐式依赖首项操作的权限与世界条件，且容易在 `live` 环境下与 `evaluateAgentGrantStatus` 出现状态不一致；改为独立令牌解析并复用单一状态判定函数。
- **在 `0133` 迁移中重算历史 `audit_log.current_hash` 以纳入 `agent_grant_id: null`**：会改写既有审计链哈希并破坏升级前后历史存证与全库 `canonicalStateHash` 连续性；改为仅对携带非空 `agentGrantId` 的新行纳入哈希负载，确保历史审计链零改写可验。

## Consequences

- `assist` 与 `evaluation` 两类智能体授权在 SQLite schema、HTTP 控制面、CLI、Command 回执与 FHIR R5 审计投影上具备完整的持久化语义与溯源链，为后续 W0-3c 收紧临床操作 `identities` 与请求网关四步拦截提供了向后兼容的数据与契约底座，同时不破坏现有 `['agent', 'human']` 测试、存量数据库升级路径与历史审计哈希链。
- `apps/server/src/runtime.ts` 在 W0 阶段默认注入 `currentWorld = 'sandbox'`（测试可通过 `IdentityService` / `IdentityRepository` 选项覆写为 `'live'`），因此在 W0-3c 与 W1-6 落地前，既有 `['agent', 'human']` 操作尚未在请求网关按世界或仅 `human` 身份阻断。
- 后续新增任何支持智能体授权执行的命令或回执／审计查询投影，均须经由共享 `CommandExecutor` 透传 `ActorContext.agentGrantId`，避免绕过追溯列与 FHIR `agent-grant-id` 扩展。
