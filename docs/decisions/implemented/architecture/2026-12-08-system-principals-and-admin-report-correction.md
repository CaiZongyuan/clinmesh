# Agent Note: 系统主体原语、三医技系统主体落库与管理员报告更正归属

Status: implemented

## Problem

在医技自动回报、后台 Outbox 调度与管理员报告更正三条链路上，身份与审计边界存在三处长期缺口：

1. **主体类型与系统角色缺乏契约层显式建模**：`ActorContext` 未区分人类（`human`）、智能体（`agent`）与系统主体（`system`），系统执行者只能复用散落在调用点中的角色字符串；`RoleCode` 仅覆盖 10 个临床人类岗位，缺少独立于人类岗位的系统角色契约与 FHIR `AuditEvent`／`Provenance` 系统角色编码规则。
2. **后台医技回报依赖硬编码系统主体且绕过数据库激活态校验**：`simulation-outbox-handlers.ts` 直接在代码中拼装 `actor-lis-system`、`actor-ris-system`、`actor-pathology-system` 的 `ActorContext`，既未在 `workspace_actor` 中落库对应 `kind = 'system'` 数据行，也未在执行前核验系统主体是否处于 `active` 状态或是否越出进程内操作与资源白名单，导致停用系统主体无法阻断后台回报。
3. **管理员报告更正路由隐式改写为系统角色导致审计失真与回执不可查**：检验、放射、病理三类报告更正 HTTP 路由将已登录管理员的 `ActorContext.roleCode` 临时改写为 `lis-system`／`ris-system`／`pathology-system`，造成更正记录在 `audit_log`、`AuditEvent` 与 `Provenance` 中丢失管理员真实角色，并使管理员无法按本人上下文通过 `GET /api/his/v1/command-receipts` 查询自己提交的更正回执。

## Decision

部分取代[门诊完诊七项门禁、报告已阅与受控不可变修订](../feature/2026-08-25-encounter-completion-policy.md)中关于报告更正改写为 `lis-system` 执行者的归属约定（现行行为与接口合同归[安全与可靠性](../../../architecture/security-and-reliability.md)及[检查、检验与报告](../../../architecture/examinations-and-reports.md)拥有，整体 L0 内核原语脉络汇总于[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)），落地以下四项设计：

1. **契约层主体类型与独立系统角色枚举**：
   - 在 [his.ts](../../../../packages/contracts/src/his.ts) 新增 `actorKindSchema`（`'human' | 'agent' | 'system'`）及独立于 10 岗位 `roleCodeSchema` 的 7 值 `systemRoleCodeSchema`（`system-background`、`lis-system`、`ris-system`、`pathology-system`、`previsit-intake-system`、`followup-care-system`、`patient-channel-system`），并在 `sessionContextSchema.shape.actor` 中声明收窄后的可选 `actorKind`（仅 `'human' | 'agent'`，会话上下文不承载 `'system'`）。
   - [command-executor.ts](../../../../apps/server/src/kernel/command-executor.ts) 在 `ActorContext` 增加可选 `actorKind?: ActorKind` 并导出 `resolveActorKind`（省略时默认 `'human'`）；`provenanceAgents` 与 `#appendAudit` 仅对 `resolveActorKind(context) === 'system'` 或 `roleCode` 属于 `systemRoleCodeSchema` 的无 `practitionerId` 主体写入 `CodeSystem/system-role`，其他无 `practitionerId` 执行者仅保留 `{ text: context.roleCode }`，避免非系统执行者被误标为系统角色。
   - [audit-query.ts](../../../../apps/server/src/kernel/audit-query.ts) 在 `AuditEventView` 与查询结果中暴露 `roleCode`；服务端 8 处持久化或恢复任务所用的严格 `ActorContext` Zod 校验器均以可选字段兼容含与不含 `actorKind` 的历史记录。
2. **显式系统主体解析入口与进程内操作／资源白名单**：
   - [system-principals.ts](../../../../apps/server/src/modules/identity/domain/system-principals.ts) 声明检验、放射、病理 3 个医技系统主体的角色、组织与进程内操作／资源白名单（含纯校验器 `assertSystemActorOperationAllowed`），并使用 `Object.hasOwn` 防止原型链键名误判。
   - [identity-service.ts](../../../../apps/server/src/modules/identity/application/identity-service.ts) 在人类会话解析填充 `actorKind: 'human'`、Agent 授权解析填充 `actorKind: 'agent'`，并提供 `IdentityService.resolveSystemActor`：核验 `workspace_actor` 存在且 `kind = 'system'`、`status = 'active'`（不要求 `practitioner_role_binding`），并校验 `(operation, resource)` 白名单，未激活或越权时确定性抛出 `IdentityError`（403/404）；[runtime.ts](../../../../apps/server/src/runtime.ts) 同时向 [command-executor.ts](../../../../apps/server/src/kernel/command-executor.ts) 注入 `authorizeSystemOperation`，在 `CommandExecutor.execute()` 与 `replayIfExists()` 开启事务和调用处理器之前，对所有 `actorKind === 'system'` 或 `roleCode` 命中 `systemRoleCodeSchema` 的调用强制执行白名单校验，防止省略 `actorKind` 或伪造非系统 `actorKind` 绕过，越权立即抛出 `IdentityError('SYSTEM_ACTOR_OPERATION_NOT_ALLOWED')`（403）。操作目录 `hisOperationCatalog` 保持不向任何操作开放 `identities: ['system']`。
3. **三医技系统主体落库与可复用初始化原语**：
   - 新增 [0134_diagnostic-system-actors.sql](../../../../apps/server/drizzle/0134_diagnostic-system-actors.sql)，以 `INSERT INTO workspace_actor ... SELECT ... FROM workspace WHERE workspace_id IS NOT NULL ON CONFLICT (workspace_id, actor_id) DO NOTHING` 按工作区 `created_at` 为全部已有工作区幂等回填 `actor-lis-system`、`actor-ris-system`、`actor-pathology-system`（不落库其余 4 个系统角色的数据行）。
   - 导出可复用原语 `provisionWorkspaceDiagnosticSystemActors`（底层 `IdentityRepository.ensureDiagnosticSystemActors` 同样使用 `ON CONFLICT (workspace_id, actor_id) DO NOTHING`，保留对不存在 `workspace_id` 的外键失败语义且不复活已停用主体）；`WorkspaceRepository.install` 具备外层事务可组合性，[runtime.ts](../../../../apps/server/src/runtime.ts) 在单事务内以一致时间戳原子完成工作区安装与三医技系统主体落库，使新建库、旧库升级与备份恢复三条路径的 `canonicalStateHash` 确定一致。
4. **后台医技回报统一经系统主体执行、管理员报告更正回归本人归属**：
   - [diagnostics-outbox-handlers.ts](../../../../apps/server/src/modules/diagnostics/application/diagnostics-outbox-handlers.ts)（自[仿真解耦、医技药房后台处理器归位、业务时间接口与外键白名单降至 54](2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)起迁回 `diagnostics` 模块注册）中全部 14 处检验、功能检查、影像、病理与冠脉造影后台处理器均经 `IdentityPort.resolveSystemActor` 解析并执行；异步回报处理器在生成前后均校验系统主体激活态，中途停用时直接失败关闭而不落入业务失败分支，且在模型结果未知（`ambiguous`）分支安全捕获 `IdentityError` 以保住不自动重试边界。
   - [routes.ts](../../../../apps/server/src/modules/diagnostics/http/routes.ts) 移除检验、放射、病理报告更正路由的系统角色改写逻辑，直接以管理员本人 `ActorContext`（`roleCode: 'administrator'`）调用对应更正命令；三类更正服务仅授权 `administrator`，完整保留 `DiagnosticReport` 分类、编码与执行关联字段不变，`Provenance`、`AuditEvent`、`audit_log` 与 `command_receipt` 统一归属管理员本人并支持管理员按本人身份查询回执。

## Alternatives considered

- **将 7 个系统角色并入 `RoleCode` 并为系统主体伪造 `Practitioner`／`PractitionerRole` 绑定**：会让人类岗位选择器、登录会话校验与 UI 角色表混入不可登录的后台主体，模糊“岗位授权”与“进程内系统主体”的边界；改为独立 `systemRoleCodeSchema` 并在 `resolveSystemActor` 中显式跳过 `practitioner_role_binding` 更清晰且最小侵入。
- **使用 `INSERT OR IGNORE` 落库系统主体**：SQLite 的 `INSERT OR IGNORE` 会同时吞掉外键违例（例如传入不存在的 `workspaceId`），掩盖调用方编程错误；改用 `ON CONFLICT (workspace_id, actor_id) DO NOTHING` 可在保持幂等、不覆盖已停用状态的同时让外键违例立即显式失败。
- **按 `context.practitionerId === undefined` 一律标注 `CodeSystem/system-role`**：部分不绑定临床执业人记录的后台管理员任务（如目录发布）同样不带 `practitionerId`，按缺省判断会将其错误标为系统角色；仅在 `resolveActorKind(context) === 'system'` 或命中 `systemRoleCodeSchema` 时写入 `system-role` 可精确区分。
- **保留管理员报告更正路由中的系统角色改写、另建管理员回执旁路查询**：会持续扭曲审计链与 `Provenance` 责任主体，并增加回执归属特例；改为让管理员以本人 `administrator` 身份直接执行并保持 `DiagnosticReport` 资源结构不变，既消除特例又使责任可追溯。

## Consequences

- 任一工作区在新建、旧库升级或备份恢复后均确定存在检验、放射、病理与后台四个 `kind = 'system'` 的 `workspace_actor` 行（`actor-system-background` 及内核入站可靠性管线系统主体白名单由[内核入站可靠性管线、死信二进制保留清扫与后台系统主体](2026-12-08-kernel-inbound-reliability-and-background-principal.md)补齐，门诊外部同步直入接诊与外部报告入账的系统主体白名单分别由[门诊收费门禁策略与直入接诊](2026-12-08-outpatient-payment-gate-policy-and-direct-intake.md)和[外部报告线性修订链与跨期病灶定锚](2026-12-08-external-report-ingestion-and-finding-link.md)接入）；停用任一系统主体即可确定性阻断对应后台操作，且不影响其他主体的正常执行。
- 后台医技自动回报的 `audit_log`、`AuditEvent`、`command_receipt` 与 `Provenance` 统一归属对应系统主体与系统角色；管理员发起的检验、放射、病理报告更正统一归属管理员本人与 `administrator` 角色，且管理员可经统一回执接口查询自己的更正回执。
- 服务端严格解析持久化 `ActorContext` JSON 的所有仓储与恢复任务均需在各自 schema 中保留可选 `actorKind` 字段，以避免带有 `actorKind` 的运行时上下文被严格 schema 拒绝；`human`、`agent` 与 `system` 三类主体的运行期世界与身份门禁由[服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截](2026-12-08-gateway-and-cli-world-mode-enforcement.md)统一按 `workspace.world_mode` 与 CLI 本地三步预检执行。
