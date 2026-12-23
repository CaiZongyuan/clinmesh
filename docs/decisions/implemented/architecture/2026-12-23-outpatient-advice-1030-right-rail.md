# Agent Note: 门诊右栏 1030 样式与单轨草稿融合

Status: implemented

## Problem

门诊医生工作台右栏（`workspace-shell.tsx` + `advice-cards.tsx`）先前采用两行顶部标题加扁平白色卡片流，存在四处体验与信息架构短板：

1. 标题行与「诊疗建议 / 助手对话」模式切换占用两行垂直高度，且无待核对计数与宽屏阅读模式。
2. 通用层与专病候选均不可折叠，异步建议生成中缺乏确定性实时总览打底；建议补问为静态文本列表，无法一键带入悬浮问诊窗。
3. 右栏仅呈现 `OutpatientAdviceRevision.candidates`，无法在同一视口查看并定位中栏共享单轨 `ClinicalChangeset` 中来自病历、处方或对话助手的待核对草稿与冲突／拦截态。
4. 底部仅保留单行纯文本追问按钮，缺少固定停靠的可折叠操作台与阶段下一步引导。

## Decision

保留当前分支的服务端权威单轨 `ClinicalChangeset`、版本化循证建议 `OutpatientAdviceRevision` 与页面人工责任边界，以纯前端模块化改造方式（零后端或数据库契约变更）对齐 `issue-1030-inpatient-monitoring` 的信息架构与视觉层级：

- **单行双页签顶栏与紧凑专病条**：[workspace-shell.tsx](../../../../apps/web/src/shell/workspace-shell.tsx) 将右栏顶栏收敛为单行 `h-12`（双页签按钮保留精准 `aria-label`、视觉数字徽标 `aria-hidden`，新增宽屏模式切换）；[advice-cards.tsx](../../../../apps/web/src/features/outpatient/advice-cards.tsx) 顶部呈现紧凑专病伴随条，同时展示已启用完整管理包、只提示识别包与推荐可启用包，并完整保留 `m1-outpatient` 单包原子替换协议。
- **双轨四卡实时总览**：新增纯模型 [outpatient-advice-overview-model.ts](../../../../apps/web/src/features/outpatient/outpatient-advice-overview-model.ts)，融合确定性实时 `DoctorCaseDetail`／`ClinicalChangeset` 与版本化 `OutpatientAdviceRevision`，投影为可独立折叠及一键全开／全收的「患者总体情况」四卡（关键信息分析、临床诊断与评估、检查建议、治疗与处方建议）。普通号未启用专病包时严守不输出诊断或处置的红线；建议补问芯片点击后直接写入 `useFloatingConsultationStore` 并展开悬浮问诊窗；「本院报告」三态与检查补选、批量加入内嵌于「检查建议」卡。
- **直连单轨 Changeset 的折叠草稿明细区**：新增 [outpatient-advice-drafts-model.ts](../../../../apps/web/src/features/outpatient/outpatient-advice-drafts-model.ts) 与 [outpatient-advice-drafts-section.tsx](../../../../apps/web/src/features/outpatient/outpatient-advice-drafts-section.tsx)，按 `诊断 → 检验检查 → 处方 → 病历录入` 组织域筛选与手风琴分组（阻塞／冲突／待核对组自动展开），提供定位中栏与带 `agentResponsibility` 的采纳／忽略动作，与中栏共享同一服务端提案状态。为守住 `/consultation` 冷启动包体预算（`@staff-entry-budget` < 2 MB），草稿明细面板、`advice-candidates.tsx` 专病候选区、`advice-review.tsx` 及 `advice-legacy-prompts.tsx` 回退路径均经 `lazyWorkspace` 按需懒加载。
- **可折叠停靠操作台**：新增 [outpatient-advice-action-dock.tsx](../../../../apps/web/src/features/outpatient/outpatient-advice-action-dock.tsx)，固定停靠底部并复用 `.cm-suggestions-dock` 与 `.cm-agent-working-bars` 语义动效（尊重减少动效偏好），提供刷新态律动提示、「为什么这样建议」追问入口与确定性阶段下一步跳转芯片。

## Alternatives considered

- **直接移植 1030 分支的 `ClinicalSuggestionsPane` 与客户端草稿桥（`clinical-suggestions-bridge.ts`）**：会恢复已被当前分支退役的双真相源本地草稿与静默自动采纳机制，破坏单轨 `ClinicalChangeset` 并发修订保护与页面人工责任边界，且需引入 `update_clinical_overview` / `propose_clinical_suggestions` 后端工具耦合，故未采用。
- **在服务端扩展 `OutpatientAdvice` 新增四卡独立 LLM 字段**：会扩大模型输出 schema 与校验失败面并触发跨包契约升版；前端确定性 HIS 状态叠加现有 `general` + `candidates` 已可覆盖全部四卡实时展示且零等待空屏，故首期保持契约不变。

## Consequences

- 右栏首屏密度、折叠可控性与跨页签定位体验对齐 `1030` 样式，同时保持零后端变更、零双真相源与 `@staff-entry-budget` 模块化拆分。
- 所有写操作控件继续强制声明 `agentResponsibility`／`data-agent-confirm`，右栏不渲染高危临床审批卡；相关组件与端到端测试已同步四卡总览标题断言并保留普通号防越界与报告三态覆盖。
