# Agent Note: 门诊右栏双层连续架构与诊前事实展示

Status: implemented

## Problem

门诊医生工作台在引入真实大模型版本化循证建议后暴露出四类结构性体验与事实缺陷：

1. [诊疗建议组件](../../../../apps/web/src/features/outpatient/clinical-advice.tsx)先前依赖 `!open.isPlaceholderData` 且挂载在病历页内部，后台重算真实模型或草稿水合期间会清空版本化建议并退回旧版检查勾选界面，导致医生跨页签流转时临床分析突然消失；同时「诊疗建议」与「助手对话」使用两套不同宽度外壳。
2. 循证建议与[诊前交接区](../../../../apps/web/src/features/outpatient/previsit-handoff-panel.tsx)需要保留来源，确保更正后使用同一版本的事实。
3. 患者端预问诊仅在模型临场输出 `openuiProgram` 时才渲染交互控件，真实场景下大量缺口退回纯文本，且对话气泡与组件内 `prompt` 重复显示、最终核对页与 `ConfirmCard` 存在双入口。

## Decision

1. **右栏生命周期上移与双层连续架构**：将 `AdvicePortal` 从 `ClinicalDocumentPage` 上移至 `CaseDetail`，按 `(scope, caseId, encounterId)` 独立持有稳定快照与延迟 300ms 刷新提示，跨患者立即清空；[AdviceReview](../../../../apps/web/src/features/outpatient/advice-review.tsx) 承接常驻临床判断（含可选短读字段 `rationale` / `attention` / `changeSummary` 与基于 `E1..En` 短编号校验映射的 `keyEvidenceRefs`，异常指标强制优先、完整历史收口至 `EncounterReviewWindow`），[ChestPainAdvice](../../../../apps/web/src/features/outpatient/chest-pain-advice.tsx) 收敛为按当前页签适配且允许留空的上下文辅助层；门诊工作台在 [workspace-shell.tsx](../../../../apps/web/src/shell/workspace-shell.tsx) 内统一「诊疗建议 / 助手对话」单一 `<aside>` 外壳与持久化宽度（复用 [use-right-rail-width.ts](../../../../apps/web/src/shell/use-right-rail-width.ts) 与 `ClinicianAssistantSidebar` `embedded` 模式）。
2. 诊前自述按[就诊事实](2026-12-17-visit-facts.md)保存主体、四态及出处。
3. 患者交流和核对依赖[预问诊会话](2026-12-18-previsit-agent.md)交付的逐轮结果。
4. **临床微动效与非核心噪音收口**：全部复用 `@clinmesh/ui` 既有 Motion Tokens 并收短 `cm-evidence-arrival` 至 `440ms`；自动语音播报在无系统语音引擎时静默降级为文字（麦克风采集错误仍保留明确提示），后台 Ambient 修订竞态归类为 `superseded` 而非误报 `failed`。

## Alternatives considered

1. 直接扩展 `intakeFacts().facts` 与 `chestPainAssessmentSchema` 将家族史、吸烟等直接注入 CDS 输入：会引入跨模块契约级联变更且扩大未经医生核实的自述参与循证计算的边界，故保留独立 `buildPrevisitSummaryFacts()` 投影。
2. 在 `intakeInputSchema` 新增结构化 `selection` 字段并行承载患者 OpenUI 选择：会与现有已支持 `string | number | string[]` 的 `value` 协议形成双真相源，增加校验与冲突仲裁成本，故冻结输入协议。
3. 点击病历输入框即自动折叠诊前小结：会导致输入区跳动与光标锚点漂移，改为显式手动收起并按病例记忆状态。

## Consequences

跨页签切换与后台模型重算期间医生临床分析不再消失或回退，双模式右栏切换无宽度跳动；诊前小结消除串槽并降低长文视觉噪音；患者预问诊在 390px 移动端稳定获得与缺口匹配的交互卡片且保持纯文本兜底与严格 CSP / 零职工隔离边界。
