# Agent Note: 门诊实时问诊无感伴随病历记录与可执行推荐动作

Status: implemented

## Problem

门诊悬浮问诊窗（C1 底部胶囊条 / C2 悬浮画中画，见 `#689–#691`）解耦了医患对话与病历编辑器，但医生在连续问诊过程中仍需手动将患者回答整理写入 12 字段结构化病历，并在右侧 `Clinician Assistant` 中手工发起下一步追问或检查评估指令。如果直接复用旧的 `consultationRecording` 同步机制，既会与正在推进的 W2-3 旧录屏表清理（`#742`）产生合并冲突，也缺乏细粒度字段溯源、医生手改保护、体格检查防杜撰红线及高危操作隔离。

## Decision

在现有 `pi-durable` 临床助手运行时与既有门诊病历草稿 Command（`encounter.clinical-document.draft.set`）之上，实现单向事件驱动的**门诊实时问诊无感伴随副驾驶（Ambient Consultation Copilot，Issue `#763`）**：

1. **零新增业务 SQLite 表与零跨模块耦合**：伴随水印（`lastProcessedTurnSequence` / `pendingTurnSequence`）、字段级溯源（`fieldProvenance`）与最新推荐动作（`latestSuggestedActions`）统一存入 `pi-durable` 会话作用域自定义文档 `ClinMeshAmbientStateDoc`（`clinmesh.ambient_state`），并复用既有 SSE `status-patch` + `mutationVersion` 自动刷新通道；不新增业务表、不修改 `table-ownership.ts` / `canonicalStateHash` / `apps/server/src/composition/`，也不碰 `consultationRecording` 与旧录屏表。
2. **专用增量协议与单点可替换写入适配层**：新增 `POST /api/agents/sessions/:sessionId/ambient-events`（400ms 前端去抖 + 服务端水印幂等去重 + `whenBusy: 'followUp'` 排队不打断医生手聊 + 零额外 LLM 调用组装增量问诊与专病摘要上下文）与 `POST /api/agents/sessions/:sessionId/ambient-provenance`（单字段 `accept` / `revert`）。新增两个内置工具 `macro_clinical_document_patch_draft` 与 `emit_clinical_suggestions`，所有病历草稿落盘统一经 `patchClinicalDocumentDraftViaAdapter` 单一适配函数封装，便于后续 W3 `Clinical Changeset`（`#692`）无痛替换写口。
3. **强制临床安全护栏（Ambient Safety Fence + W3 B5 前向兼容）**：
   - 通过 `AmbientTurnRuntimeTracker` 在 `GenerationTask.beforeRequest` 标记当前执行中的伴随轮次；伴随轮次内硬阻断一切 `risk: 'high-risk-write'`、`batch_confirm_clinical_orders`、`macro_consultation_ask`（防医患循环提问）及前端 UI 导航/操作桥接工具（`ui_navigate_workspace` / `ui_act_workspace` / `ui_stage_form_draft` / `ui_undo_agent_edits`），返回结构化 `AMBIENT_TURN_FORBIDDEN` 且零弹窗、零静默提交。
   - 硬阻断模型根据口头对话写入 `physicalExamination`（`PHYSICAL_EXAM_SOURCE_NOT_ALLOWED`），首写前完整保留分诊客观体征基线；跳过前端实时上报的 `humanEditedFields`，保护医生未保存手改；病历签署后自动锁定草稿写入，仅保留推荐动作。
4. **前后端解耦与双向可验证交互**：
   - `features/assistant` 与 `features/outpatient` 零跨特性导入，全部状态协调经 `apps/web/src/shell/consultation-ambient-store.ts` 与 TanStack Query 缓存完成。
   - 默认策略为标准模式关闭、`CLINMESH_PREVIEW_MODE`（`session.previewMode === true`）默认开启，并支持头部「随问诊记录」开关与 `localStorage` 持久化覆写；即使侧栏收起，开启状态下后台会话列表与 SSE 仍保持联通。
   - 右侧侧栏将伴随输入投影为紧凑单行事件条（不泄漏内部 marker），在回复下方渲染三类可执行动作卡片（`ask-patient` 空闲直发/忙时回填草稿、`assistant-action` 发起临床指令、`inspect-record` 定位并高亮目标字段）；左侧病历字段内联提供 `✦ 第 N 轮 · 定位原话`、`✓` 接受与 `撤回`，患者对话气泡同步展示 `← 已写入 <字段>` 反向跳转胶囊。

## Alternatives considered

1. **复用并扩展现有 `consultationRecording` 与 9 张旧音频/同步表**：被否决。同事的 W2-3 重构（`#742`）正在移除旧录屏管线与相关表结构，继续扩展会制造直接的代码与迁移冲突，且无法复用 `pi-durable` 会话历史与工具审计链路。
2. **引入服务端 `DomainEventBus` 监听问诊完成事件自动驱动助手**：被否决。在 W2 组合根重构进行期间修改 `apps/server/src/composition/` 与事件总线风险高，且无法直接拿到浏览器端尚未保存的 `humanEditedFields` 与预览态开关偏好。由前端轻量桥接上报 `latestTurnSequence` + 服务端水印去重与鉴权边界，既保持无冲突又能实时保护未保存手改。
3. **让伴随轮次直接经 `@ui-sdk/react` UI Bridge 操作浏览器 DOM 表单**：被否决。后台伴随同步期间抢夺 DOM 焦点或切换页签会打断医生正常阅片与开单；统一经服务端草稿 Command 写入并借助既有 `mutationVersion` + `mergeDocumentText` 无感合入，仅在医生主动点击「定位原话」或「核对字段」时执行定位滚动。

## Consequences

- **正向收益**：门诊演示与日常接诊实现“悬浮窗连续问诊 + 左侧 12 字段病历无感增量更新 + 右侧可执行追问与临床动作推荐 + 双向原话溯源与单字段撤回”完整闭环，零新增业务迁移、零跨 feature 耦合，且与 W2/W3 架构演进完全前向兼容。
- **维护约束**：
  - 凡涉及伴随轮次可调用工具集合或 `hisOperationCatalog` 高危分级变更，需保持 `AMBIENT_FORBIDDEN_TOOL_NAMES` 与 `requiresClinicianConfirmation` 同步受测。
  - 后续 W3 落地 `Clinical Changeset` 时，只需替换 `apps/server/src/modules/agent-runtime/application/ambient-consultation-service.ts` 中的 `patchClinicalDocumentDraftViaAdapter`，无需改动前端溯源卡片与桥接协议。
