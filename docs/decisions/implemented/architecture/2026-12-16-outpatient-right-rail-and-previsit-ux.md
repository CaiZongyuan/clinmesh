# Agent Note: 门诊右栏双层连续架构、诊前事实防串槽与预问诊受控 OpenUI

Status: implemented

## Problem

门诊医生工作台在引入真实大模型版本化循证建议后暴露出四类结构性体验与事实缺陷：

1. [诊疗建议组件](../../../../apps/web/src/features/outpatient/clinical-advice.tsx)先前依赖 `!open.isPlaceholderData` 且挂载在病历页内部，后台重算真实模型或草稿水合期间会清空版本化建议并退回旧版检查勾选界面，导致医生跨页签流转时临床分析突然消失；同时「诊疗建议」与「助手对话」使用两套不同宽度外壳。
2. 循证建议与[诊前小结](../../../../apps/web/src/features/outpatient/previsit-summary.tsx)默认将整段长文本、全部证据明细与全部历史版本卡片平铺输出；且 [previsit-plan.ts](../../../../apps/server/src/modules/outpatient/domain/previsit-plan.ts) 直接按提问 `card.item` 将患者答非所问的家族史或吸烟/高血压归入过敏史或近期用药。
3. 患者端预问诊仅在模型临场输出 `openuiProgram` 时才渲染交互控件，真实场景下大量缺口退回纯文本，且对话气泡与组件内 `prompt` 重复显示、最终核对页与 `ConfirmCard` 存在双入口。

## Decision

1. **右栏生命周期上移与双层连续架构**：将 `AdvicePortal` 从 `ClinicalDocumentPage` 上移至 `CaseDetail`，按 `(scope, caseId, encounterId)` 独立持有稳定快照与延迟 300ms 刷新提示，跨患者立即清空；[AdviceReview](../../../../apps/web/src/features/outpatient/advice-review.tsx) 承接常驻临床判断（含可选短读字段 `rationale` / `attention` / `changeSummary` 与基于 `E1..En` 短编号校验映射的 `keyEvidenceRefs`，异常指标强制优先、完整历史收口至 `EncounterReviewWindow`），[ChestPainAdvice](../../../../apps/web/src/features/outpatient/chest-pain-advice.tsx) 收敛为按当前页签适配且允许留空的上下文辅助层；门诊工作台在 [workspace-shell.tsx](../../../../apps/web/src/shell/workspace-shell.tsx) 内统一「诊疗建议 / 助手对话」单一 `<aside>` 外壳与持久化宽度（复用 [use-right-rail-width.ts](../../../../apps/web/src/shell/use-right-rail-width.ts) 与 `ClinicianAssistantSidebar` `embedded` 模式）。
2. **诊前独立事实投影与防串槽**：冻结 `intakeFacts().exertional.facts` 与 CDS `chestPainAssessmentSchema` 不变，在 [previsit-facts.ts](../../../../apps/server/src/modules/outpatient/domain/previsit-facts.ts) 新增独立 `buildPrevisitSummaryFacts()` 并在 [previsit-summary.ts](../../../../packages/contracts/src/previsit-summary.ts) 增加可选 `facts` 与 `chiefComplaint`；对 `allergy` / `medication` 执行相关性校验，答非所问的亲属病史、吸烟或既往高血压正确归位并保持原提问项待补问；前端 `PrevisitSummary` 采用中性卡片、结构化字段网格与按病例记忆的手动收起/展开紧凑态。
3. **预问诊受控 OpenUI 与统一核对**：冻结 `intakeInputSchema`，新增 [previsit-openui.ts](../../../../apps/server/src/modules/outpatient/application/previsit-openui.ts) 在模型未提供程序或受控降级时为明确临床缺口（`now`/`site`/`radiation`/`associated`/`frequency`/`duration`/`onset`/`severity`/`riskFactors`）确定性下发经过校验的 `cm-openui-v2` 组件（同时对被安全守卫拒收的模型程序保持诚实纯文本降级）；`BodyAtlas` 补齐已知主部位与 `radiation` 放射模式，宿主通过 `hidePrompt` 消除重复标题，普通问答轮禁止 `ConfirmCard` 提前提交，统一由 `review` 阶段确定性渲染核对卡。
4. **临床微动效与非核心噪音收口**：全部复用 `@clinmesh/ui` 既有 Motion Tokens 并收短 `cm-evidence-arrival` 至 `440ms`；自动语音播报在无系统语音引擎时静默降级为文字（麦克风采集错误仍保留明确提示），后台 Ambient 修订竞态归类为 `superseded` 而非误报 `failed`。

## Alternatives considered

1. 直接扩展 `intakeFacts().facts` 与 `chestPainAssessmentSchema` 将家族史、吸烟等直接注入 CDS 输入：会引入跨模块契约级联变更且扩大未经医生核实的自述参与循证计算的边界，故保留独立 `buildPrevisitSummaryFacts()` 投影。
2. 在 `intakeInputSchema` 新增结构化 `selection` 字段并行承载患者 OpenUI 选择：会与现有已支持 `string | number | string[]` 的 `value` 协议形成双真相源，增加校验与冲突仲裁成本，故冻结输入协议。
3. 点击病历输入框即自动折叠诊前小结：会导致输入区跳动与光标锚点漂移，改为显式手动收起并按病例记忆状态。

## Consequences

跨页签切换与后台模型重算期间医生临床分析不再消失或回退，双模式右栏切换无宽度跳动；诊前小结消除串槽并降低长文视觉噪音；患者预问诊在 390px 移动端稳定获得与缺口匹配的交互卡片且保持纯文本兜底与严格 CSP / 零职工隔离边界。
