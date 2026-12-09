# Agent Note: propose 操作模式、院内术语映射审核工作流与住院诊断编码放行

Status: implemented

## Problem

在临床助手与外部智能体受限直写契约落地之后，医院本地编码接入与治理仍存在三处缺口：

1. **智能体缺少安全提案模式**：在 `live` 与 `sandbox` 世界中，智能体或辅助同步流程需要提交本地编码到标准概念的映射建议，但既不能直接生效改变临床决策，也不应依赖仅限沙盒评测的写授权。
2. **术语映射审核缺少强边界与历史可回溯能力**：需要支持单条/批量提议、管理员审核批准/驳回/作废、改版原子作废旧生效行、外部术语同步（`external-sync`）入队审阅，同时严格阻止智能体审核与管理员自审，并允许按任意历史判断日期回看生效资格。
3. **住院诊断编码存在固定前缀锁**：住院诊断确认此前硬编码限制编码前缀，导致自定义参考发行版编码或经医院审核批准的本地精确映射无法通过正式诊断校验。

## Decision

衔接[智能体写入身份门禁与四步网关](2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)及[服务端网关读取真实 workspace.world_mode 与 CLI 本地拦截](2026-12-08-gateway-and-cli-world-mode-enforcement.md)，落实[可组合纵向模块运行切片与三层开源边界](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)中的 `propose` 操作模式，在契约、持久化层、业务服务、内置助手黑名单与管理员 CLI Skill 中同步落地四项机制：

1. **新增 `mode: 'propose'` 操作模式**：
   - 在 [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 为操作目录新增 `propose` 模式，统一约束为 `risk: 'write'`、`identities: ['agent', 'human']`、`worlds: ['sandbox', 'live']`、`idempotency: 'required'`，走 `CommandExecutor` 留存幂等回执与审计，仅写入待审态记录而不改动任何已生效临床状态；在 `sandbox` 与 `live` 双世界下 `assist` Agent Grant 均可直接调用，且禁止在只读 `codemode` 中编排。
2. **`hospital_concept_mapping` 表与 5 项治理操作**：
   - 通过 [0139_hospital-concept-mapping.sql](../../../../apps/server/drizzle/0139_hospital-concept-mapping.sql) 落库 `hospital_concept_mapping`（由 `hospital-catalog` 模块独占所有权），以数据库 `CHECK` 约束与部分唯一索引同时守护非自审（`reviewer_actor_id != proposed_by_actor_id`）、唯一待审键、唯一已批准键与改版 `supersedes_mapping_id` 链完整性。
   - 在 [concept-mapping-service.ts](../../../../apps/server/src/modules/hospital-catalog/application/concept-mapping-service.ts) 实现 `list`、`propose`、`approve`、`reject`、`deprecate` 5 项操作；所有经 `propose` 提交的提案（含 `external-sync`）均记录 `proposed_by_actor_id = context.actorId`，确保人类管理员即使指定 `external-sync` 也无法绕过业务层与数据库双层防自审检查，同时保留外部系统 `externalReviewerId` 仅作审阅参考。
   - 仅当 `review_status = 'approved'`、`relation = 'exact'` 且 `effective_date <= 判断日期`（历史回看同时核对 `approved_at` / `deprecated_at` 生效窗口）时才具备临床事实总账规范化、专病评分、红线拦截与住院诊断放行资格。
3. **审核操作硬拉黑出内置助手与全部外部 Agent Grant**：
   - 将 `catalog.concept-mappings.approve`、`catalog.concept-mappings.reject`、`catalog.concept-mappings.deprecate` 纳入 [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 的 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 与 [agent-capabilities.ts](../../../../packages/contracts/src/agent-capabilities.ts) 的 `isHardBlacklistedHisOperation`，确保 CLI 本地预检、服务端 Grant 签发与四步操作网关（含 `sandbox` `evaluation` Grant）均以 `OPERATION_IDENTITY_NOT_ALLOWED` 拦截，且内置临床助手不暴露也不执行上述审核操作；服务层仍保留 `CONCEPT_MAPPING_REVIEW_HUMAN_ONLY` 纵深防线。
   - 同步更新 [clinmesh-administrator/SKILL.md](../../../../apps/cli/skills/clinmesh-administrator/SKILL.md)。
4. **解除住院诊断编码前缀硬锁与公共词表合并**：
   - 住院诊断正式确认改为查验有效参考发行版诊断编码或本工作区当前已批准精确映射，不再依赖固定编码前缀；`clinical-evidence` 中提取共享医院术语映射合并 helper，供专病运行时与知识语义检索统一复用。

## Alternatives considered

- **允许 `sandbox` 下的 `evaluation` Agent Grant 签发术语审核权限，仅依赖业务层返回 `CONCEPT_MAPPING_REVIEW_HUMAN_ONLY`**：会让评测授权表面上“持证可审”并把审核工具暴露给内置助手确认卡，与纯人类审核红线冲突；将其直接并入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 与硬黑名单，实现网关、CLI 与内置助手全链路一致拒绝。
- **对 `external-sync` 提案将 `proposed_by_actor_id` 置空以方便管理员审核**：会导致人类管理员通过传 `sourceKind: 'external-sync'` 绕过防自审；始终记录提案者 `actorId` 既能彻底封堵人类自审，又因智能体/外部同步主体的 `actorId` 绝不等于人类管理员而完全不影响管理员批量审核外部同步映射。

## Consequences

- 智能体可在 `sandbox` 与 `live` 双世界使用 `assist` Grant 安全提交映射提案并查询回执，但无法审核生效，人类管理员无法自审自己提交的任何提案。
- 临床事实总账、专病评分、知识词表检索与住院诊断确认共享同一已批准精确映射资格规则，并支持按历史判断日期确定性回溯。
