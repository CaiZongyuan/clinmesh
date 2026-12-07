# Agent Note: 人类 Cookie 三入口岗位校验与管理员当前激活岗位判定

Status: implemented

## Problem

在早期身份与权限实现中，服务端对人类 Better Auth Cookie 会话与管理员资格的校验存在三类不一致边界：

1. **人类 Cookie 请求在网关层跳过操作目录岗位校验**：`IdentityService.resolveActorContext` 与 `resolveRequestActor` 仅在 Bearer 智能体路径检查操作目录与授权清单，人类 Cookie 路径只解析会话而不核验当前激活岗位是否属于 `hisOperationCatalog` 中该操作的 `roles`，导致缺少路由内重复校验的接口存在越岗调用风险。
2. **命令回执查询缺少人类目标操作岗位核验**：`resolveReceiptActor` 在人类 Cookie 路径仅解析通用会话，未校验当前激活岗位是否有权访问目标 `operationId`，可能允许无权岗位凭已知幂等键读取其他岗位的命令回执。
3. **管理员权限判定与多岗位医生报告更正工作流耦合**：部分管理入口按用户 `availableRoles` 是否拥有管理员资格放行，与“单一当前激活 `PractitionerRole` 决定本次请求权限”的原则冲突；而收紧为仅看当前激活岗位 `administrator` 后，同时具备管理员资格的医生在工作台执行检验、影像、病理报告更正时需在不削弱服务端强校验的前提下完成切岗提交。

## Decision

在保留单一当前激活 `PractitionerRole` 主体模型的前提下，补齐人类 Cookie 三入口岗位校验并收紧管理员判定，与[写操作身份收紧、四步请求网关拦截与评测授权迁移](2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)统一收敛到 `assertOperationGatewayPolicy`（完整认证与授权合同见[安全与可靠性](../../../architecture/security-and-reliability.md#认证授权与审计)）：

1. **人类 Cookie 三入口统一岗位校验与失败关闭**（[identity-service.ts](../../../../apps/server/src/modules/identity/application/identity-service.ts)）：
   - `resolveRequestActor`／`resolveActorContext`：凡命中 `hisOperationCatalog` 的 Cookie 请求一律经 `#assertHumanOperationAllowed` 核验当前激活岗位属于 `operation.roles`，越岗返回 403 `ROLE_NOT_ALLOWED`（只读操作拒绝保留原有失败读审计 `auditDeniedRead: true`）；未知或未注册的操作 ID 统一失败关闭返回 403 `OPERATION_NOT_ALLOWED`；未纳入操作目录的常规路由维持原会话解析与各自路由级守卫。
   - `resolveReceiptActor`：Cookie 分支直接复用 `resolveRequestActor` 已解析的 `actor` 核验目标操作（先归一化历史别名 `synthetic-case.authored-pack.prepare` → `admin.authored-case-pack.prepare`），并以 `auditDeniedRead: false` 执行岗位校验，避免二次会话查询与目标只读 `AuditEvent` 误写污染。
   - `resolveAdministratorActor` 与 `#administratorSession`：统一严格按当前激活岗位 `actor.roleCode === 'administrator'` 判定管理员权限（不再采信休眠态的 `availableRoles`）；其中 `resolveAdministratorActor` 先经 `resolveRequestActor` 完成目录策略检查再断言激活岗位为 `administrator`。
2. **显式登记既有非目录双权例外（`model-usage` `reconcile`／`reprice`）**：
   - [routes.ts](../../../../apps/server/src/modules/agent-runtime/http/routes.ts) 中的 `POST /api/model-usage/requests/:attemptId/reconcile` 与 `.../reprice` 位于 `hisOperationCatalog` 之外，显式保留[安全与可靠性](../../../architecture/security-and-reliability.md#模型用量查询)既定的双权合同：调用方须同时具备管理员成员资格（`session.availableRoles` 含 `administrator`）与当前有效住院临床读取岗位（`session.actor`），既防止纯管理员岗位越过住院病例责任隔离下钻病例明细，又允许具备双重的临床账号在不丢失病例作用域的前提下完成 DRG 用量核对与补算。
3. **医生工作台报告更正的串行临时切岗过渡机制（`runWithAdministratorRole`）**：
   - 为不削弱服务端严格按当前激活岗位 `administrator` 鉴权的原则，前端在 [api-client.ts](../../../../apps/web/src/shell/api-client.ts) 提供共享过渡辅助函数 `runWithAdministratorRole`，包装门诊检验、影像与病理三处报告更正动作：通过模块级串行队列 `enqueueAdministratorRoleSwitch` 串行化并发请求，先调用 `selectRole` 临时切换至 `administrator`，提交更正后无论成功或失败均切回原 `practitionerRoleId` 并核验恢复结果；正常路径不触发 `sessionQueryKey` 卸载当前工作台，仅当恢复原岗位失败时调用 `onRestoreFailed` 失效会话缓存且不吞掉原始错误。

## Alternatives considered

- **继续在全局管理员路由上放行 `availableRoles` 含 `administrator` 的任意激活岗位**：违背“当前激活岗位即最小权限边界”的审计与安全模型，会使具备管理员资格的医生在常规临床浏览及内置临床助手 Cookie 调用期间隐式拥有管理写权限。
- **强行将 `model-usage` `reconcile`／`reprice` 改为仅允许激活岗位 `administrator`**：会破坏既有双权隔离合同——纯 `administrator` 激活岗位本身不具备住院病例责任读取作用域，强改将导致病例作用域判定冲突或被迫扩大管理员临床数据可见面。
- **要求医生在顶部切换器手动切岗至管理员再更正报告，或直接向 `outpatient-doctor` 开放系统级报告更正写接口**：前者在报告核验闭环中引入多步人工切岗摩擦；后者在缺乏专用更正授权模型前会模糊管理员与医生职责边界。采用串行 `runWithAdministratorRole` 是在服务端严格激活岗位鉴权与现有交互体验之间的过渡取舍。

## Consequences

- 全部纳入 `hisOperationCatalog` 的 HTTP／FHIR 接口及 `command.receipt.get` 在人类 Cookie 与智能体 Bearer 两条路径上强制执行一致的激活岗位拦截，管理员目录路由与 `#administratorSession` 仅认可当前激活 `administrator` 岗位；`model-usage` `reconcile`／`reprice` 作为唯一非目录双权既有例外显式留痕，防止日后被误判为权限回退。
- **`runWithAdministratorRole` 的过渡代价与后续演进方向**：由于 `selectRole` 会临时修改当前浏览器会话在服务端的全局激活岗位，在切岗提交至恢复完成的短暂窗口内，同一会话下的并发请求（如其他标签页、后台轮询或内置临床助手经 Cookie 发起的调用）会观察到临时 `administrator` 岗位并据此放行或被拒；若恢复原岗位请求因网络中断失败，会话会停留在 `administrator` 岗位直至会话失效刷新同步状态。后续演进应评估改为显式确认的管理员切岗入口，或为临床报告更正设计独立的窄权限操作授权，以彻底退役前端临时切岗机制。
