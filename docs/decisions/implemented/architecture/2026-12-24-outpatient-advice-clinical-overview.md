# Agent Note: 门诊诊疗建议结构化四卡总览输出（clinicalOverview）

Status: implemented

前端四卡展示与缺失字段回退确定性模板已由[门诊右栏分行](./2026-12-31-outpatient-advice-rows.md)取代；`clinicalOverview` 合同、服务端守卫与普通号隔离仍以本记录为准。

## Problem

在 [门诊右栏 1030 样式与单轨草稿融合](2026-12-23-outpatient-advice-1030-right-rail.md) 交付的 S1–S3 阶段中，右栏四卡总览（「关键信息分析 / 临床诊断与评估 / 检查建议 / 治疗与处方建议」）已由确定性实时 HIS 状态与 `OutpatientAdviceRevision` 基础字段（`general`、`guidance`、`evidence`、`candidates`）稳定支撑，但在病例级精准表达上仍有四处局限：

1. 卡片 2 的鉴别引导、单条诊断支持依据（`rationale`）与缺乏证据（`missingEvidence`）只能复用整轮 `guidance` 或通用阶段文案，无法按单个主／次／待排诊断逐条说明依据与缺项。
2. 卡片 3 的检查目标与排查优先级策略、卡片 4 的治疗目标、过敏／合并症安全策略、用药要点与危重住院／转诊评估提醒仅依赖静态阶段模板，缺少针对当前病例实况的精炼建议。
3. 直接把宽泛自由文本纳入既有严格 JSON 合同会放大整轮校验失败率与 15 秒超时风险；若缺乏服务端硬剥离，普通号未启用专病包时还存在越界透出诊断或处置的风险。

## Decision

在 `OutpatientAdviceRevision` 单轨版本化模型内新增可选严格字段 `clinicalOverview`，由服务端单一真相源守卫并由前端逐项优先消费、无缝回退既有确定性模板：

- **紧凑严格契约**：[clinical-prompt-cards.ts](../../../../packages/contracts/src/clinical-prompt-cards.ts) 新增 `outpatientAdviceClinicalOverviewSchema`（`.strict()`）与 `outpatientAdviceClinicalOverviewDiagnosisItemSchema`，严格限定文本长度与数组上限（`keyInfo.summary ≤ 320`、`infoGaps ≤ 6`；`diagnosis.intro ≤ 240`、`items ≤ 6`；`workup.goal ≤ 200`、`strategy ≤ 240`；`treatment.goal ≤ 200`、`strategy ≤ 240`、`medicationNotes ≤ 4`、`dispositionAlert ≤ 240`）。字段为可选，旧版历史快照无损兼容，无需新增 HTTP 路由或 DDL 迁移。
- **服务端单一真相源安全守卫与局部容错降级**：[outpatient-advice-generator.ts](../../../../apps/server/src/modules/cds/application/outpatient-advice-generator.ts) 在 `adviceOutputContract` 的 `wire` JSON Schema 中按 `hasActivePack` 约束四卡结构（普通号将 `diagnosis`/`workup`/`treatment` 约束为 `null`），并在解析与持久化前统一执行 `sanitizeClinicalOverview`：
  1. 普通号未启用专病包时强制剥离 `diagnosis`、`workup`、`treatment`，仅保留合法 `keyInfo`；
  2. 全量文本执行违禁模式（`Case Truth`、`nice.org.uk` 等触发整轮拦截）与「中医／西医」标签过滤；
  3. `clinicalOverview` 缺失、超长、超数组上限或局部结构非法时安全降级剥离，绝不阻断核心 `general` 与 `candidates` 产出，避免放大整轮 strict JSON 校验失败率。
- **前端逐项消费、兜底隔离与只读边界**：[outpatient-advice-overview-model.ts](../../../../apps/web/src/features/outpatient/outpatient-advice-overview-model.ts) 与 [advice-cards.tsx](../../../../apps/web/src/features/outpatient/advice-cards.tsx) 优先消费 `revision.clinicalOverview`，任何缺失或部分缺失字段逐项无缝回退既有 S1 确定性模板；按编码或名称将单条诊断的 `rationale`／`missingEvidence` 关联至已录诊断、待签诊断或待排鉴别子卡；卡片 4 展示用药要点与只读危重住院／转诊评估提醒（不触发自动开立住院证或内联高危临床审批卡）；普通号在前端同步做兜底隔离，严禁展示诊断、检查或治疗模型内容。

## Alternatives considered

- **将 `clinicalOverview` 设为必填并纳入顶层严格失败门禁**：一旦模型单字段超长或偶发额外键名就会导致整轮建议失败、丢弃合法的 `general` 与 `candidates`，显著抬高 15 秒窗口内的失败率；改为 `wire` 强约束 + 解析端局部容错降级剥离后，既保留高质量结构化输出，又守住核心建议稳定性。
- **独立新增第二套门诊总览生成接口或客户端草稿桥**：会破坏 `OutpatientAdviceRevision` 单轨版本化与 `ClinicalChangeset` 权威边界，增加额外模型调用和双真相源漂移风险，故未采用。

## Consequences

- 专病启用态下四卡总览可直接呈现病例定制的精炼摘要、单条诊断支持依据／缺乏证据、检查目标与排查策略、治疗目标、安全策略、用药要点与只读危重评估提醒；历史快照与局部缺失场景零破坏无缝回退 S1 确定性模板。
- 普通号在服务端（持久化前硬剥离）与前端（渲染前兜底隔离）双层守卫下继续严守零诊断／零处置越界红线，且未引入任何新首屏重组件或写操作旁路。
