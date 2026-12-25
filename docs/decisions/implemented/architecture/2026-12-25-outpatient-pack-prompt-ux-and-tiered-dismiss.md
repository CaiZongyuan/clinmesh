# Agent Note: 门诊专病规则提示紧凑折叠与识别提示风险分层轻量忽略

Status: implemented

## Problem

门诊诊断、检验检查与处方页升级为方案 A+ 单列可变表格后，表格下方裸露的专病包规则提示（`OutpatientPackSuggestionsSection`）及组套风险行（`OrderSetRiskNote`）存在四类高频交互与视觉噪点：

1. 每条排雷项与识别提示各占一张独立高卡片，且已加入上方待签批表的排雷项仍继续占卡显示置灰「已加入待签批」，挤占首屏开单空间。
2. 检验「全部高频」与单类「检验」页表尾快捷补加条（`quickStripItems`）会重复列出已在 AI 建议行或下方未处理高危排雷清单中出现的检验项目（如 D-二聚体）。
3. 无论高危排雷项（`rule-out-checklist`）／组套风险卡（`order-set-risk`）还是非阻断「只提示」识别卡（`recognition`），点击忽略／移除都在行内撑开双列下拉框与手写 ≥ 4 字说明表单，对非阻断识别提示造成过高填写摩擦。
4. 外院待核实结果直接混排在卡片正文内，拉长开单视图高度。

需求范围与验收标准见 [Issue #1119](https://github.com/CaiZongyuan/clinmesh/issues/1119)。

## Decision

同时落地前端紧凑交互（方案 A）与后端风险分层轻量忽略协议（方案 B），在零 SQLite 表结构迁移的前提下降低临床交互摩擦并维持完整审计与人工确认门禁：

1. **风险分层忽略契约与服务端守卫（方案 B）**：
   - [`packages/contracts/src/clinical-prompt-cards.ts`](../../../../packages/contracts/src/clinical-prompt-cards.ts) 通过 `clinicalPromptDismissReasonSchema.partial().extend(...)` 将 `clinicalPromptDismissBodySchema` 中的 `reasonCode` 与 `note` 调整为可选输入（显式传入不足 4 字的 `note` 仍由 schema 拒绝）；`clinicalOverrideReasonSchema` 与 SQLite `clinical_prompt_card_dismissal` 表约束（6 项 `CHECK` 枚举与 `note` 非空）保持不变，避免数据库迁移风险。
   - [`apps/server/src/modules/cds/application/clinical-prompt-card-service.ts`](../../../../apps/server/src/modules/cds/application/clinical-prompt-card-service.ts) 在 `#executeDismiss` 中按 `targetCard.category === 'recognition' && targetCard.blockingTier === 'none' && input.ruleOutItemId === undefined` 精准分流：仅对非阻断 `recognition` 识别卡放行省略 `reasonCode`／`note`，由服务端归一化为受控审计默认值（`clinical-judgement` / `已阅识别提示，本次暂不处理`）并落库完整忽略记录、回执与审计；其余所有类别（`rule-out-checklist`、`order-set-risk`、`indication-alert`、`missing-fact` 等）及逐项 `ruleOutItemId` 忽略缺失任一字段均返回 `400 INVALID_INPUT`。
   - 同步更新 [`packages/contracts/src/his-operations.ts`](../../../../packages/contracts/src/his-operations.ts)（保持向后兼容 `version: 2`）、[`apps/cli/skills/clinmesh-doctor/SKILL.md`](../../../../apps/cli/skills/clinmesh-doctor/SKILL.md)、[`apps/cli/skills/clinmesh-inpatient/SKILL.md`](../../../../apps/cli/skills/clinmesh-inpatient/SKILL.md) 及命令示例漂移测试。
2. **紧凑可折叠专病规则提示条、微弹层一键原因胶囊与快捷去重（方案 A）**：
   - [`apps/web/src/features/outpatient/pack-panel-parts.tsx`](../../../../apps/web/src/features/outpatient/pack-panel-parts.tsx) 将 `OutpatientPackSuggestionsSection` 收口为单一紧凑边框容器：顶部 1 行摘要头显示分级计数徽标（未处理排雷项、已入待签项、识别提示项、待核实外院事实数）与 `aria-expanded` 展折按钮；仅在存在未入待签批表的非 `tipOnly` 排雷项（含本院未开展排雷项）时默认展开，仅存非阻断识别卡或排雷项已全部入表／已开／已处理时默认折叠；已加入待签批表的项收进摘要头「已入待签 N 项」计数。同时在 [`packages/core/src/clinical-prompt-cards.ts`](../../../../packages/core/src/clinical-prompt-cards.ts) 为 `report-arrived` 的未核实外院／自报 `missing-fact` 提示卡补齐 `factSummaryZh`（含具体指标名、数值、单位与日期），[`pack-suggestion-model.ts`](../../../../apps/web/src/features/outpatient/pack-suggestion-model.ts) 优先消费 `factSummaryZh`，`PackExternalVerify` 核实前后均原地保留可读数值与日期（消除核实后仅剩多行重复“外院结果已核实”的上下文丢失），并将识别包关联外院记录独立渲染为「外院记录核实」区（即使识别提示卡折叠或已被忽略仍可逐条核实）。
   - [`apps/web/src/features/cds/disease-pack-view.tsx`](../../../../apps/web/src/features/cds/disease-pack-view.tsx) 新增 `PackDismissPopover`（替代原行内展开表单并供门诊排雷项与 [`order-set-selector.tsx`](../../../../apps/web/src/features/pharmacy/order-set-selector.tsx) 组套风险行共用）：提供 4 个临床高频一键原因胶囊（映射合法 `ClinicalOverrideReason` + 标准 ≥ 4 字医学说明，逐项携带 `data-agent-confirm`）与可展开「自定义原因…」表单；非阻断 `tipOnly` 识别行直接以带 `data-agent-confirm` 的「忽略」按钮 1 键调用方案 B 轻量接口。
   - [`pack-suggestion-model.ts`](../../../../apps/web/src/features/outpatient/pack-suggestion-model.ts) 提供共享 `collectExcludedQuickLabIds` 辅助函数，在 [`outpatient-unified-investigation-panel.tsx`](../../../../apps/web/src/features/outpatient/outpatient-unified-investigation-panel.tsx) 与 [`laboratory-page.tsx`](../../../../apps/web/src/features/outpatient/laboratory-page.tsx) 复用同一份 `usePackPanelSupport` 状态对表尾 `quickStripItems` 去重，零额外网络请求。

## Alternatives considered

- **为 `clinical_prompt_card_dismissal` 新增 SQLite 迁移放宽 `reason_code` / `note` 为可空或新增 `acknowledged` 枚举值**：需要跨库迁移表结构、兼容旧库与快照哈希，且可能弱化审计表字段完备性；在服务层按 `recognition` 类别归一化为现有合法受控枚举与明确中文审计说明即可零迁移达成相同目标，故不改表结构。
- **仅做方案 A 前端快捷预设、不放开后端识别卡轻量忽略**：识别卡（`tipOnly`）仍需弹出浮层选原因或由前端硬编码伪装原因，语义上混淆了“非阻断提示已阅”与“临床排雷不采纳”；分层开放后端 `recognition` 轻量忽略语义更诚实且 CLI / Agent 契约一致。
- **放宽所有提示卡（含排雷清单与组套风险卡）免填理由忽略**：高危排雷项与双抗出血等组套风险涉及医疗安全防线，放弃排查必须保留明确临床理由，因此保持仅对 `category === 'recognition' && blockingTier === 'none' && ruleOutItemId === undefined` 放宽，并维持 Tier 2 `ClinicalOverride` 原强校验不变。

## Consequences

- 门诊检验与诊断页在存在未处理排雷项时以单容器紧凑分割行清晰呈现且自动排除快捷条重复项，在仅存非阻断识别卡或排雷全部处理后自动折叠为 1 行摘要条，不挤占 A+ 可变表格首屏空间。
- 医生忽略高危排雷／组套风险由“展开大表单 → 下拉选原因 → 手打 ≥ 4 字 → 提交”降为微弹层 1 键原因胶囊（同时保留自定义原因兜底），忽略非阻断识别提示降为 1 键点击，且全部入口保留 `data-agent-confirm` 人工确认边界与服务端完整审计留痕。
- `doctor.case.clinical-prompts.dismiss` 与 `inpatient.clinical-prompts.dismiss` 保持向后兼容 `version: 2`，既有携带 `reasonCode` / `note` 的客户端与历史回放行为完全不变。
