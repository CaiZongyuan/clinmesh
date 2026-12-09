# Agent Note: 写操作身份收紧、四步请求网关拦截与评测授权迁移

Status: implemented

## Problem

在完成操作目录 `worlds` / `identities` 元数据扩充与[评测授权用途持久化、发放校验、令牌解耦与审计追溯](2026-12-07-evaluation-grant-purpose-and-audit-traceability.md)之后，HIS 操作目录与请求网关之间仍存在三处安全与契约缺口：

1. **现有写与草稿操作尚未收紧为仅人类可执行**：`packages/contracts/src/his-operations.ts` 中全部既有 `mode: 'command'` 与 `mode: 'draft'` 写操作仍保持 `identities: ['agent', 'human']`，普通临床辅助（`assist`）智能体授权仍可获发并直接提交写命令或覆写医生草稿，未能将“智能体直写”严格收敛至 `sandbox` 专属 `evaluation` 授权边界。
2. **服务端请求网关未统一执行四步拦截顺序**：`IdentityService.resolveActorContext` 与 `IdentityService.resolveReceiptActor` 在人类会话路径仅检查岗位，在智能体令牌路径仅检查 allowlist 并把岗位失配归为 `OPERATION_NOT_ALLOWED`，未对命中 `hisOperationCatalog` 的全部请求按统一顺序校验当前世界（`worlds`）、Grant 授权清单、主体身份／`sandbox` 下的 `evaluation` 授权与岗位（`ROLE_NOT_ALLOWED`），导致 `live` 世界无法阻断仅 `sandbox` 操作，也无法拦阻存量或直接入库的 `assist` Grant 调用仅 `human` 写操作。
3. **运行时 CLI Skills 未对齐评测授权与四步网关错误语义**：除只读 `clinmesh-fhir` 外的运行时 CLI Skills 仍默认以普通智能体授权描述写操作，未明确区分直接写入仅限 `sandbox` 下的 `evaluation` 授权以及四步网关对应的确定性错误码。

本决策由 [Issue #698](https://github.com/CaiZongyuan/clinmesh/issues/698) 交付。

## Decision

在继承[Agent Native HIS CLI 决策](2026-08-31-agent-native-his-cli.md)与[评测授权用途持久化、发放校验、令牌解耦与审计追溯](2026-12-07-evaluation-grant-purpose-and-audit-traceability.md)确立的单岗位 Grant、一次性令牌、`purpose` 区分与 `agentGrantId` 审计溯源基线之上，收紧操作目录身份元数据并在服务端统一落地四步网关拦截（其中关于服务端网关默认硬编码 `'sandbox'` 与 CLI 本地前置拦截部分已由[服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截](2026-12-08-gateway-and-cli-world-mode-enforcement.md)部分取代，现行合同归[Agent 接入与能力边界](../../../architecture/agent-integration.md)）：

1. **单一身份名单收紧与唯一恢复例外**：在 `packages/contracts/src/his-operations.ts` 中，全部 `mode: 'command'` 与 `mode: 'draft'` 写操作的默认 `identities` 收紧为 `['human']`（`sandbox` 与 `live` 两个世界沿用同一份 `identities` 定义，不设第二份按世界分叉的身份名单）；仅对 `encounter.clinical-document.sign.cancel` 显式登记 `identities: ['agent', 'human']`，维持“只含撤回操作的智能体授权”的签署准备取消与恢复语义；全部 `mode: 'query'` 与 `mode: 'preview'` 操作保持 `['agent', 'human']`。目录构造继续调用 `assertHisOperationIdentityInvariants` 永久禁止 `system` 出现在 `draft` 与 `high-risk-write` 操作上。
2. **服务端请求网关四步固定顺序拦截**：在 `apps/server/src/modules/identity/domain/accounts.ts` 新增纯策略函数 `assertOperationGatewayPolicy`，并由 `apps/server/src/modules/identity/application/identity-service.ts` 在 `resolveActorContext`（覆盖全部经 `resolveRequestActor` / `resolveAdministratorActor` 路由的 `/api/his/v1/*`、`/api/sim/v1/*` 与 `/fhir/R5/*` 目录入口）及 `resolveReceiptActor`（同时核验 `command.receipt.get` 与目标操作，并在 Bearer 路径先于 allowlist 核验请求操作与目标操作的世界边界）统一调用。在完成认证（Cookie 会话解析或 `#resolveValidatedAgentToken` 复用 `evaluateAgentGrantStatus` 校验令牌存活与 `live` 下 `evaluation` 授权失效）后，按严格四步顺序执行授权判定（W0 当前世界默认 `'sandbox'`，支持通过 `currentWorld` 注入 `'live'`）：
   - **第 1 步（世界）**：`currentWorld` 必须属于 `operation.worlds`，否则无论人类还是智能体一律返回 403 `OPERATION_WORLD_NOT_ALLOWED`（短路在数据库 allowlist 查询与岗位校验之前，热路径零额外 SQLite 语句）。
   - **第 2 步（授权清单）**：仅主体为持 Bearer 令牌的智能体时校验操作是否在 `agent_grant_operation` 清单内，否则沿用 403 `OPERATION_NOT_ALLOWED`。
   - **第 3 步（身份／`sandbox` 评测授权）**：Cookie 人类要求 `operation.identities` 包含 `'human'`；Bearer 智能体同步校验“非 `sandbox` 世界禁用 `evaluation` 授权”与 `isAgentGrantOperationIdentityAllowed`（要求 `operation.identities` 包含 `'agent'`，或主体持 `evaluation` 授权、当前世界为 `'sandbox'` 且操作允许 `'human'`，与 `isOperationAuthorizedForActor` 保持纵深一致），否则返回 403 `OPERATION_IDENTITY_NOT_ALLOWED`。在 `live` 世界中，`evaluation` 授权在令牌校验层即由 `evaluateAgentGrantStatus` 判为 `'invalidated'`（返回 401 `AGENT_TOKEN_INVALID`，与 `/api/agent/v1/grants`、`/api/agent/v1/context` 及 `isActorContextAuthorized` 口径一致），策略层第 3 步提供纵深双重守卫。
   - **第 4 步（岗位）**：核验当前激活岗位属于 `operation.roles`，否则对人类与智能体统一返回 403 `ROLE_NOT_ALLOWED`（人类读拒绝保留原有失败读审计）。
3. **运行时 Skills 契约对齐**：除只读 `clinmesh-fhir` 外，其余所有运行时 `apps/cli/skills/clinmesh-*` Skills 统一声明直接写入仅限 `sandbox` 下的 `evaluation` 授权、唯一恢复例外 `encounter.clinical-document.sign.cancel` 以及四步网关与令牌失效错误码语义，由 CLI 合同测试锁定防漂移。
4. **与后续实施决策的衔接边界**：服务端网关改为直接读取持久化 `workspace.world_mode`、上下文接口暴露 `worldMode`／`purpose` 以及 CLI 本地三步预检已由[服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截](2026-12-08-gateway-and-cli-world-mode-enforcement.md)交付；内置临床助手与可选只读代码执行边界见[Agent 接入与能力边界](../../../architecture/agent-integration.md)。

## Alternatives considered

- **在请求网关将第 3 步（身份）排在第 2 步（授权清单）之前**：会导致持 `evaluation` 授权或只读 `assist` 授权的智能体调用清单外写操作时被误报为 `OPERATION_IDENTITY_NOT_ALLOWED` 而非 `OPERATION_NOT_ALLOWED`，与既有的最小权限 allowlist 拒绝契约冲突；保持“世界 → 授权清单 → 身份／评测授权 → 岗位”四步顺序既确保跨世界请求最先被阻断，又保持清单外调用返回 `OPERATION_NOT_ALLOWED`、存量或越权 `assist` 清单内写操作返回 `OPERATION_IDENTITY_NOT_ALLOWED`。
- **把 `encounter.clinical-document.sign.cancel` 一并收紧为仅 `['human']`**：会破坏既有“只含撤回操作的智能体授权可取消未消费签署准备并恢复未完成记录任务”的故障恢复合同；将其作为唯一显式登记的 `['agent', 'human']` 写命令例外保留，并在契约不变量单测中锁定例外集合精确为该单一项。
- **在 `live` 世界绕过 `evaluateAgentGrantStatus` 对 `evaluation` 令牌的失效判定，改为仅在第 3 步返回 403**：会造成 `/api/agent/v1/grants` 报 `invalidated`、`/api/agent/v1/context` 报 401 `AGENT_TOKEN_INVALID`、异步复检 `isActorContextAuthorized` 报 `inactive`，而业务接口却把已失效令牌视为有效会话的口径分裂；保持 `#resolveValidatedAgentToken` 复用 `evaluateAgentGrantStatus` 返回 401 `AGENT_TOKEN_INVALID`，并在 `assertOperationGatewayPolicy` 第 3 步保留对 `evaluation` 仅限 `sandbox` 的纵深守卫。

## Consequences

- `hisOperationCatalog` 的 Catalog hash 因写／草稿操作 `identities` 收紧而变更，既有基于旧目录签发的未到期 Agent Grant 将按原有安全设计自动失效，要求管理员重新按 `assist`（仅读／预检／`sign.cancel`）或 `sandbox` 专属 `evaluation`（含写操作）签发授权。
- 所有命中操作目录的 HTTP 与 FHIR 入口（含 `command.receipt.get` 目标操作核验）在 `sandbox` 与注入 `live` 世界下均受到统一的四步网关保护，热路径零新增 SQLite 语句且 `resolveReceiptActor` 的 Bearer 路径消除了一次重复令牌校验查询。
- 新增任何 `mode: 'command'` 或 `mode: 'draft'` 操作默认仅允许 `['human']`（确需允许受控系统主体执行的操作如 `outpatient.case.direct-intake`、`evidence.external-report.ingest` 与内核入站操作，须显式登记并在系统主体白名单守卫）；`assist` 智能体可安全提交待审提案的 `mode: 'propose'` 模式与纯人类不可代理审核清单（`HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`）已由[propose 操作模式、院内术语映射审核工作流与住院诊断编码放行](2026-12-08-propose-mode-and-hospital-concept-mapping-workflow.md)落地并纳入契约不变量单测。
