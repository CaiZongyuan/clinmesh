# Agent Note: 门诊右栏 1030 样式与单轨草稿融合

Status: implemented

四卡总览、按域筛选的草稿明细和可折叠操作台已由[门诊右栏分行](./2026-12-31-outpatient-advice-rows.md)取代；顶栏页签、专病伴随位置、指南抽屉、单轨草稿、同诊次恢复与懒加载预算仍以本记录为准。

## Problem

门诊医生工作台右栏（`workspace-shell.tsx` + `advice-cards.tsx`）先前采用两行顶部标题加扁平白色卡片流，存在五处体验与信息架构短板：

1. 标题行与「诊疗建议 / 助手对话」模式切换占用两行垂直高度，且无待核对计数、宽屏阅读模式与收起态运行提示。
2. 通用层与专病候选均不可折叠，异步建议生成中缺乏确定性实时总览打底；建议补问为静态文本列表，无法一键带入悬浮问诊窗；卡片缺少诊断依据／缺失证据、检查目标与关键指标异常摘要、处方待签与高危评估提示。
3. 专病伴随条仅局限于建议页签内，切至「助手对话」后丢失专病上下文，且缺乏便捷的门诊确定性评分与离线指南原文只读查阅入口。
4. 右栏仅呈现 `OutpatientAdviceRevision.candidates`，无法在同一视口查看并处理中栏共享单轨 `ClinicalChangeset` 的冲突对比、安全拦截详情、目录价格与可用性、撤销复原以及同诊次已忽略草稿恢复。
5. 底部仅保留单行纯文本追问按钮，缺少固定停靠的可折叠操作台、后端实时工具进度与按诊疗阶段触发起草草稿的能力。

## Decision

保留当前分支的服务端权威单轨 `ClinicalChangeset`、版本化循证建议 `OutpatientAdviceRevision` 与页面人工责任边界，分两阶段（`#1105` 基础重构 + `#1106` S1–S3 深度补齐）对齐 `issue-1030-inpatient-monitoring` 的信息架构与交互闭环：

- **单行双页签顶栏与跨页签共享专病伴随条**：[workspace-shell.tsx](../../../../apps/web/src/shell/workspace-shell.tsx) 将右栏顶栏收敛为单行 `h-12`（双页签按钮保留精准 `aria-label`、视觉数字徽标 `aria-hidden`，新增宽屏模式切换），并在双页签上方开辟 `SpecialtyDockSlot`（[advice-slot.tsx](../../../../apps/web/src/shell/advice-slot.tsx)）使紧凑专病伴随条在「诊疗建议 / 助手对话」间常驻；右栏收起期间若建议刷新或助手仍在运行，在右下角渲染悬浮进度胶囊一键展开回看。
- **按需懒加载的专病评分与自由调宽指南阅读抽屉**：新增 [advice-specialty-drawer.tsx](../../../../apps/web/src/features/outpatient/advice-specialty-drawer.tsx)（经 `lazyWorkspace` 按需加载，冷启动零增量），直连既有只读接口 `GET /api/his/v1/doctor/cases/:caseId/clinical-scores` 与 `GET /api/his/v1/doctor/cases/:caseId/guideline-topics`（零 AI 调用）。指南抽屉左边缘内置拖拽调宽手柄（最小 `384px` 至全屏自由拉动），默认提供纯展示态双栏 PDF 句内断行清理与竖排推荐分级表重组（`parseGuidelinePassageBlocks`），并保留「查看原始提取文本」一键切换以守住逐字可溯源边界。
- **双轨四卡实时总览深度投影**：[outpatient-advice-overview-model.ts](../../../../apps/web/src/features/outpatient/outpatient-advice-overview-model.ts) 与 [advice-cards.tsx](../../../../apps/web/src/features/outpatient/advice-cards.tsx) 融合实时 `DoctorCaseDetail`／`ClinicalChangeset` 与版本化 `OutpatientAdviceRevision`，投影可独立折叠及一键全开／全收的四卡总览（含单卡全标题栏点击热区与 `.cm-advice-card` 扫光溢出隔离）。普通号未启用专病包时严守不输出疾病诊断、鉴别或处置的红线；「关键检查指标」自动过滤诊断类事实并对自带单位的结果值去重；建议补问芯片点击带入悬浮问诊窗；「本院报告」三态与检查补选、批量加入内嵌于「检查建议」卡。
- **直连单轨 Changeset 的冲突／拦截／撤销与同诊次恢复**：[outpatient-advice-drafts-model.ts](../../../../apps/web/src/features/outpatient/outpatient-advice-drafts-model.ts) 与 [outpatient-advice-drafts-section.tsx](../../../../apps/web/src/features/outpatient/outpatient-advice-drafts-section.tsx) 提供参考价与本院目录可用性提示、处方与无需用药互斥提示、三段结构化「依据」、手改冲突双栏对比弹窗（「追加到末尾／覆盖为建议内容」经 `clinical-changeset.edit` 写入）、安全拦截详情弹窗、已入草稿条目撤销（检测医生手改二次确认 + Toast 一键复原）与底部「已忽略的建议（M）」恢复抽屉。
- **遵循不可变状态机的同诊次草稿恢复接口（`clinical-changeset.restore`）**：在 [clinical-proposal.ts](../../../../packages/contracts/src/clinical-proposal.ts)、[his-operations.ts](../../../../packages/contracts/src/his-operations.ts)、[clinical-proposal-repository.ts](../../../../apps/server/src/modules/clinical-proposal/infra/clinical-proposal-repository.ts) 与 [clinical-proposal-service.ts](../../../../apps/server/src/modules/clinical-proposal/application/clinical-proposal-service.ts) 中新增人类医生幂等操作 `POST /api/his/v1/clinical-changesets/actions/restore`（同步注册 Operation Catalog、CLI Skills 与 Docs 沙箱运行时）。丢弃未采纳智能体草稿时以零 DDL 迁移方式留档至 `payload_json` 的 `$._dismissedDrafts`（查询与旧草稿归属判断自动剥离）；恢复处于终态 `discarded` 组的草稿时严格遵守 `0150_clinical-changeset.sql` 的 `clinical_changeset_group_draft_reentry` 与 `committed_terminal` 触发器，不回退终态，而是并入当前同槽位开放 `draft` 组或新建同槽位 `draft` 组承接；同时在开启写事务前先重放既有幂等回执并按当前患者实况与目标槽位载荷同步重跑 `runStaticPrecheck`（含只读 CDS 过敏／禁忌核验），避免恢复瞬间展示过期绿灯。
- **消除闲置时钟心跳与静默重拉导致的更新动效频闪**：[workspace-events.ts](../../../../apps/web/src/features/outpatient/workspace-events.ts) 收到常规 60 秒 `clock` 事件时仅刷新业务时钟、队列与病例基础查询后提前返回，不再穿透失效草稿、外院资料与右侧建议缓存；[clinical-advice.tsx](../../../../apps/web/src/features/outpatient/clinical-advice.tsx) 仅在首次无历史建议加载、显式手动重试或后端 `adviceRun.status === 'running'` 时展示「正在更新」动效。
- **可折叠停靠操作台与 2 MB 冷启动预算守卫**：[outpatient-advice-action-dock.tsx](../../../../apps/web/src/features/outpatient/outpatient-advice-action-dock.tsx) 固定停靠底部，运行态优先显示后端实时工具进度（经 `clinician-assistant-sidebar.tsx` 的 `onActivityChange` 上报）并回退至阶段文案，空闲态提供「为什么这样建议」、手动刷新、「按当前阶段生成草稿」（经 `ambient-quote.ts` 的 `requestStageDrafts` 触发）与确定性下一步操作芯片。为守住 `/consultation` 冷启动 `< 2,000,000 B`（`@staff-entry-budget`），`OutpatientAdviceDraftsPanel`、`advice-candidates.tsx`、`advice-review.tsx`、`advice-legacy-prompts.tsx`、`advice-specialty-drawer.tsx` 以及非首屏的 `FaceToFaceScribePanel`、`DoctorCompletionActionBar` 均通过 `lazyWorkspace` 按需懒加载。

## Alternatives considered

- **直接移植 1030 分支的 `ClinicalSuggestionsPane` 与客户端草稿桥（`clinical-suggestions-bridge.ts`）**：会恢复已被当前分支退役的双真相源本地草稿与静默自动采纳机制，破坏单轨 `ClinicalChangeset` 并发修订保护与页面人工责任边界，且需引入 `update_clinical_overview` / `propose_clinical_suggestions` 后端工具耦合，故未采用。
- **放宽 `0150_clinical-changeset.sql` 触发器允许 `discarded -> draft` 状态回退**：会削弱待签批变更组的终态不可变审计保证；改为在恢复时并入开放 `draft` 组或新建同槽位 `draft` 组，同时在无签名 `discarded` 组清理 `$._dismissedDrafts`，在零 DDL 变更下完全遵守既有不可变触发器。
- **在当前阶段同步扩展 `OutpatientAdvice` 新增 LLM 结构化 `clinicalOverview` 合同（`#1106` S4）**：会扩大模型输出 schema 与回退面并涉及跨端契约升级；已按用户确认延后至后续独立迭代，当前以确定性实时 HIS 状态叠加 `general` / `guidance` / `evidence` / `candidates` 完整支撑四卡内容。

## Consequences

- 右栏首屏密度、跨页签专病上下文、指南阅读体验、冲突／拦截闭环、撤销复原与阶段起草能力全面对齐 `1030` 体验，同时保持单轨 `ClinicalChangeset` 权威性、零高危审批卡越界以及 `/consultation` 冷启动包体低于 2 MB 预算红线。
- 所有写操作控件（采纳、忽略、冲突追加／覆盖、撤销、恢复建议）继续强制声明 `agentResponsibility`／`data-agent-confirm`；新增 `clinical-changeset.restore` 已同步 Operation Catalog、CLI Skills、沙箱运行时与集成测试。
- 后续 [待签批变更已忽略草稿独立建列与服务职责拆分](./2026-12-24-clinical-proposal-dismissed-column-and-service-split.md) 已将已忽略草稿存储从 `payload_json` 的 `$._dismissedDrafts` 迁出为独立列 `dismissed_agent_draft_json` 并收紧触发器，其余同诊次恢复状态机与右栏交互决策仍以本记录为准。
