# Agent Note: 回收 9 张旧问诊自动记录表并清理跨层残留引用

Status: implemented

## Problem

历史迁移 `0054..0066` 引入了旧问诊自动记录流程与 9 张 SQLite 表（`clinical_document_agent_content` 及 8 张 `consultation_recording*`／`consultation_history_addition*` 表）。自动记录服务退役后，9 表已零在线读写，但仍滞留于活跃 schema、表归属清单与 `canonicalStateHash` 覆盖面，且契约、前端、E2E、CLI Skill、医技服务及 `@clinmesh/core/document-text` 残留死引用。本决策部分取代[门诊病历统一来源直接整理决策](../architecture/2026-10-15-unified-direct-document-recording.md)与[病历质控与自动记录合一决策](../architecture/2026-10-19-recording-quality-consolidation.md)中的自动记录部分；现行门诊文书流程见[门诊业务流程](../../../architecture/outpatient-workflows.md)。

## Decision

新增删除迁移回收 9 张旧问诊自动记录表并清理跨端残留引用：

1. **新增删除迁移并冻结历史迁移**：新增 [`0136_drop-legacy-audio-tables.sql`](../../../../apps/server/drizzle/0136_drop-legacy-audio-tables.sql)，按外键逆拓扑序 `DROP TABLE IF EXISTS` 删除 `consultation_history_addition_batch`、`consultation_recording_verification`、`consultation_recording_candidate_failure`、`consultation_recording_job`、`consultation_history_addition`、`consultation_recording_batch`、`consultation_recording_source`、`consultation_recording` 与 `clinical_document_agent_content`。现行 schema 中 `consultation_turn` 仅指向 `consultation` 且全库无外部表引用此 9 表，无需重建任何表；历史迁移 `0054..0066`、`incremental-recording-migration.ts` 与 `payment-cutover.ts` 保持冻结。
2. **收窄表归属与三路径哈希验证**：从 [`table-ownership.ts`](../../../../apps/server/src/kernel/table-ownership.ts) 移除 9 表归属（`outpatient` 表数 `36 → 27`）并补入 `retiredCapturedTables`；在全新建库、含 9 表完整外键链数据的 pre-0136 旧库升级与备份恢复三条路径上验证 9 表及显式索引清除、`consultation_turn` 完整保留且 `canonicalStateHash` 确定一致。
3. **清理跨端残留并保留活跃能力**：从 [`packages/contracts/src/his.ts`](../../../../packages/contracts/src/his.ts) 移除 `consultationRecording*` 等废弃 schema 并直接定义 12 字段 `clinicalDocumentFieldSchema`；同步清理操作摘要、前端死分支与 25 条未使用文案、孤立 E2E／测试夹具、医技服务 `publishedReportText`、`@clinmesh/core/document-text` 孤立锚点函数及 `clinmesh-doctor` Skill 文本。保留现行实时语音（`voice`）、文书 `preview-sign`／`sign`／`cancel-sign` 与 `model-usage.ts` 历史账本枚举兼容。

衔接关系：落实[可组合纵向切片](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)的 9 张旧录音表清退条款。

## Alternatives considered

- **直接删改 `0054..0066` 或修改 `payment-cutover.ts`**：破坏既有库迁移校验和与 `0103` 切换回放断言，拒绝。
- **重建 `consultation_turn` 或移除 `model-usage` 历史枚举**：`consultation_turn` 已无外键耦合，重建无收益；删除历史枚举会破坏升级库读取历史 `model_usage_attempt` 记录，拒绝。

## Consequences

活跃 schema、表归属、契约、前端、E2E 与 Skill 不再残留旧录音表与废弃流程；旧库升级可无损回放并在 `0136` 清除 9 表，同时完整保留 `consultation_turn` 与历史模型用量账本。
