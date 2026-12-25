# Agent Note: 待签批变更已忽略草稿独立建列与服务职责拆分

Status: implemented

## Problem

在 [门诊右栏 1030 样式与单轨草稿融合](./2026-12-23-outpatient-advice-1030-right-rail.md) 引入同诊次草稿恢复（`clinical-changeset.restore`）后，`clinical-proposal` 模块暴露出两处结构性债：

1. **已忽略智能体草稿暂存于 `payload_json` 的 `$._dismissedDrafts` 键**：`clinical_changeset_group.payload_json` 同时承载医生正文载荷与恢复元数据，迫使仓储层在查询（`GROUP_SELECT_COLUMNS`）、草稿更新（`updateDraftGroup`）、旧草稿归属判断（`ownsOutpatientLegacyDraftGroup`）中反复执行 `json_remove`/`json_set`；同时 `0150_clinical-changeset.sql` 的 `clinical_changeset_group_frozen_guard` 为支持无签名 `discarded` 组清理 `$._dismissedDrafts` 而整体豁免了无签名 `discarded` 组，未能阻止其 `payload_json` 被误篡改。
2. **`clinical-proposal-service.ts` 膨胀至 8,300+ 行**：生命周期钩子、视图投影与过期检测、草稿提出与编辑、采纳／忽略／恢复、预演签批、对账恢复及内部／外部执行引擎全部堆叠在单一巨类文件中，难以局部审阅与维护。

## Decision

- **独立表列 `dismissed_agent_draft_json` 与收紧冻结触发器**：新增 SQLite 迁移 [0201_clinical-changeset-dismissed-drafts.sql](../../../../apps/server/drizzle/0201_clinical-changeset-dismissed-drafts.sql)，为 `clinical_changeset_group` 新增 `dismissed_agent_draft_json TEXT NOT NULL DEFAULT '[]'`（含 `json_valid` 与 `json_type = 'array'` 约束）。迁移脚本先 `DROP TRIGGER IF EXISTS clinical_changeset_group_frozen_guard`，将历史 `draft` / `discarded` / `committed` 等各状态行中 `payload_json` 的 `$._dismissedDrafts` 幂等迁入新列并 `json_remove`，随后重建精准的 `clinical_changeset_group_frozen_guard`：
  - 未签批 `discarded` 组（`OLD.status = 'discarded' AND OLD.approved_by_actor_id IS NULL`）仅允许更新 `dismissed_agent_draft_json`（及必要的时间戳／草稿清理），严禁修改 `payload_json` 或其它冻结字段，且 `clinical_changeset_group_committed_terminal` 继续禁止回退 `status`；
  - `committed` 及所有已签批／终态组的 `payload_json` 与 `dismissed_agent_draft_json` 均完全不可变。
  - [clinical-proposal-repository.ts](../../../../apps/server/src/modules/clinical-proposal/infra/clinical-proposal-repository.ts) 的 `GROUP_SELECT_COLUMNS`、`updateDraftGroup`、`updateGroupDraftsAndDismissed` 与 `ownsOutpatientLegacyDraftGroup` 全面改读／写 `dismissed_agent_draft_json`，`$._dismissedDrafts` 彻底退出 `payload_json` 读写链路。
- **`$._reportSummary` 与 `$._fieldOrigins` 的评估取舍**：二者仅存在于 `draft` 组生命周期内（签批或丢弃后永不修改，不触发冻结守卫冲突），为控制本次迁移面并避免变动历史已签批载荷边界，本次保留二者原存储方式，仅迁出存在跨终态清理需求的 `$._dismissedDrafts`。
- **按职责边界分层拆分 `clinical-proposal-service.ts`**：保持 [clinical-proposal-service.ts](../../../../apps/server/src/modules/clinical-proposal/application/clinical-proposal-service.ts) 对外 `ClinicalProposalService` 门面、`ClinicalProposalPort`、HTTP 路由、Operation Catalog、CLI 与 `packages/contracts/` 100% 兼容，将内部实现拆分为严格无环的三层协作模块：
  - L0 共享上下文与守卫：[service-context.ts](../../../../apps/server/src/modules/clinical-proposal/application/service-context.ts)
  - L1 核心子域：[changeset-projection.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-projection.ts)（读取、视图投影、过期检测与个人事项）、[changeset-lifecycle-hooks.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-lifecycle-hooks.ts)（下层扩展点、下游状态追踪与启动恢复）、[changeset-execution-engine.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-execution-engine.ts)（执行计划、内部／外部写端口尝试与指令摘要）
  - L2 业务编排：[changeset-draft-authoring.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-draft-authoring.ts)（`propose` / `edit`）、[changeset-draft-disposition.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-draft-disposition.ts)（`adopt` / `dismiss` / `restore`）、[changeset-preview.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-preview.ts)（`previewSign` / `runPreview`）、[changeset-sign.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-sign.ts)（`sign`）、[changeset-recovery.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-recovery.ts)（`recover`）、[changeset-directive-ack.ts](../../../../apps/server/src/modules/clinical-proposal/application/changeset-directive-ack.ts)（`acknowledgeDirective`）

## Alternatives considered

- **继续将 `$._dismissedDrafts` 留在 `payload_json` 并仅在应用层剥离**：虽免去一次 DDL 迁移，但 `payload_json` 语义混杂，且无签名 `discarded` 组无法在数据库触发器层锁定医生正文 `payload_json`，故未采用。
- **一次性同时将 `$._reportSummary` 与 `$._fieldOrigins` 一并拆列**：会扩大 `0201` 回填与仓储 SQL 改动范围，且二者只在 `draft` 状态变更、不涉及无签名 `discarded` 组冻结触发器矛盾；优先保障 `dismissed_agent_draft_json` 无损迁移与触发器收紧，将剩余两键留待后续按需独立演进。
- **把 `clinical-proposal-service.ts` 拆成多个独立顶层模块或改动 `ClinicalProposalPort`**：会波及 `module.ts` 与多个下游模块的端口装配，增加跨模块回归面；保持 `ClinicalProposalService` 作为薄门面、在 `application/` 内部分层拆分即可在不破坏契约前提下显著提升可维护性。

## Consequences

- `clinical_changeset_group.payload_json` 不再混入 `$._dismissedDrafts`，数据库触发器对未签批 `discarded` 组的正文保护与 `committed` 终态不可变性均得到强化，并由 [clinical-changeset-dismissed-drafts-migration.test.ts](../../../../apps/server/tests/clinical-changeset-dismissed-drafts-migration.test.ts) 锁定旧库无损回填、空库幂等与触发器红线。
- 本决策在已忽略草稿存储方式上部分取代 [门诊右栏 1030 样式与单轨草稿融合](./2026-12-23-outpatient-advice-1030-right-rail.md) 中关于“以零 DDL 留档至 `payload_json` 的 `$._dismissedDrafts`”的说明，保留其同诊次恢复状态机与 UI 交互决策。
- `clinical-proposal-service.ts` 收敛为约 360 行的薄门面，10 个职责子模块形成严格有向无环依赖图并通过 `pnpm verify:boundaries` 与全量类型／静态检查。
