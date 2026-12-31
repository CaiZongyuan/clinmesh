# Agent Note: 门诊右栏由四卡总览改为分行

Status: implemented

## Problem

[门诊右栏 1030 样式](./2026-12-23-outpatient-advice-1030-right-rail.md)把信息放进四张卡、一个草稿明细区和一个操作台。专病号刚打开时约 6.3 屏、66 个按钮，签病历到开处方各阶段为 3.4–3.9 屏（1600×900 实测）。同一条建议在候选、卡片内草稿和草稿明细中重复出现；诊断或检查已加入待签时，下一步仍提示去录入；切换中栏页签后，右栏第一屏不变。

## Decision

- **一行一类**：[advice-cards.tsx](../../../../apps/web/src/features/outpatient/advice-cards.tsx) 按报告、还需问、诊断、检查、用药排列，行与条目的样式在 [advice-row.tsx](../../../../apps/web/src/features/outpatient/advice-row.tsx)。默认全部展开，手动开合只按行记录，不随建议版本、条数或阶段重置。
- **草稿并入对应的行**：[outpatient-advice-drafts-section.tsx](../../../../apps/web/src/features/outpatient/outpatient-advice-drafts-section.tsx) 按 `view` 把同一份 `ClinicalChangeset` 投影到顶部提醒、三个诊疗行和汇总行，候选与草稿按草稿 ID、行 ID 或目录项去重。新版建议撤下的候选，在服务端撤回同步之前不显示草稿。
- **病历草稿只计数**：中栏病历页已有逐条采纳、修改、忽略和全部采纳，右栏只显示待核对数量，并保留已采纳字段的撤销。
- **冲突默认保留医生内容**：弹窗主按钮为「保留我的」，执行忽略该草稿。
- **排危缺项来自规则**：[outpatient-advice-overview-model.ts](../../../../apps/web/src/features/outpatient/outpatient-advice-overview-model.ts) 只在专病包启用且已有报告时，用提示卡的 `ruleOutItems` 与本次申请计算仍缺项目。首份报告回来后规则状态仍是 `ordered`，因此按 `latestResult.count` 与 `requiredCount` 判断次数；结果异常的项目不提示重开。
- **一个下一步**：按阶段与待签内容给出，待签的诊断和检查提示去签批，仍缺的排危检查先于确证主诊断。
- 病情摘要在前端去重：只去掉由报告名称、数值、单位和“正常／异常”构成的句子，其余句子不改写；全部去掉时改用确定性病情事实。完整原文仍在诊疗回顾中。
- 取代[四卡总览输出](./2026-12-24-outpatient-advice-clinical-overview.md)的前端展示与模板回退，`clinicalOverview` 合同不变。
- 确定性模板的引导、目标与策略文字不再显示；模型给出的摘要、依据、检查目的、用药策略与要点保留。

## Alternatives considered

- **只在当前阶段展开一行**：更短，但医生要多点一次才能看到其他内容。产品决定默认全部展开，用去重和压缩文字控制长度。
- **「注意／现在／接下来」三块流程**：下一步更突出，但诊断、检查、用药的位置随阶段变化，不便查找，未采用。
- **保留右栏病历草稿全文与逐条采纳**：与中栏重复，是右栏最长的部分，未采用。
- **由模型判断还缺哪些检查**：结论不稳定且无法核对次数，未采用。

## Consequences

- 只改 `apps/web` 的呈现，服务端、合同、模型输出与专病包不变；`clinicalOverview.diagnosis.intro` 与 `treatment.goal`（已有 `strategy` 时）仍会生成，但界面不显示。
- 排危缺项依赖专病包清单的完整性；未命中清单时不显示「还缺」。
- 弹窗、候选、评分与指南继续按需加载，`/consultation` 冷启动仍受 2,000,000 B 预算约束。
