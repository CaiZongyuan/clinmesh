# Agent Note: 顶栏助手入口重塑与右侧双页签四域临床智能建议

Status: implemented

## Problem

1. 临床工作台顶栏原有的右侧助手开关使用 `PanelRightOpenIcon` / `PanelRightCloseIcon` 纯布局图标，仅能表达“展开/收起右侧栏”，无法向医生传达“临床 AI 助手 + 结构化临床建议”的功能语义，也缺少待采纳建议或待审批事项的实时可见提示。
2. 既有门诊伴随副驾驶与临床决策支持（CDS）分散在对话气泡、病历字段内联角标与检查目录里，医生无法在统一右侧工作区集中审阅涵盖**病历录入、诊断、检验检查与处方**四个临床域的结构化建议，也缺乏“一键采纳入中间草稿区 → 随时一键撤销 → 中间区手动编辑/删除/签发实时反向同步状态”的完整联动闭环。
3. 右侧面板既要承载当前阶段的「智能建议」与「AI 助手」协同体验，又需要保证模块边界清晰，为后续将 AI 助手升级为悬浮球形态、让右侧栏专注承载智能建议保留低成本演进路径。

## Decision

在现有 `pi-durable` 会话运行时、SSE `status-patch` 通道与 Wave 2 壳层桥接架构上，落地顶栏临床助手入口重塑与右侧双页签四域智能建议联动机制：

1. **顶栏临床助手语义入口**：
   - 将 `apps/web/src/shell/workspace-shell.tsx` 顶栏右侧开关替换为 `SparklesIcon`（助手执行中切换为旋转 `LoaderCircleIcon`）+ 响应式紧凑文字「临床助手」（容器窄于 `540px` 自动收起文字仅留图标与徽标）+ 悬浮功能说明 `Tooltip` + 动态数量 `Badge`（优先显示待采纳建议数 `info`，无待采纳建议时显示待审批数 `warning`）。
   - 保留原有 `aria-label`（`展开临床助手` / `收起临床助手`）与 `aria-expanded` 无障碍契约，确保既有读屏、键盘导航与测试稳定。
2. **零新增业务表的四域建议服务端引擎**：
   - 在 `packages/contracts/src/agent-sessions.ts` 定义覆盖 `record`、`diagnosis`、`investigation`（`laboratory` / `imaging` / `pathology` / `examination`）与 `prescription` 的判别联合契约 `clinicalSuggestionItemSchema` 及 `resolveClinicalSuggestionRequestSchema` / `ResponseSchema`，并投影至 `AgentSessionDetail.clinicalSuggestions` 与 SSE `status-patch`。
   - 新增 `apps/server/src/modules/agent-runtime/application/clinical-suggestions-service.ts` 与会话作用域 `pi-durable` 文档 `ClinMeshClinicalSuggestionsDoc`（`clinmesh.clinical_suggestions`，序列化为纯 JSON 对象并在读取边界执行 Zod 校验，零新增业务 SQLite 表），注册窄工具 `propose_clinical_suggestions` 与受 CSRF 保护的 `POST /api/agents/sessions/:sessionId/suggestions/:suggestionId/resolve`。
   - 服务端在入库前强制执行临床安全与目录富化：硬阻断 `physicalExamination`（`PHYSICAL_EXAM_SOURCE_NOT_ALLOWED`），自动匹配医院目录并补齐 `reviewedService` / `priceText` / `allowedIndicationCodes`（缺失项降级 `actionable: false`），检测同接诊防重复检查提醒、缺失确诊主诊断前置门禁提示与过敏交叉反应红线拦截（`safetyBlocker`）。
3. **右侧双页签与零跨特性耦合的四域双向联动**：
   - 在 `apps/web/src/shell/space-navigation-store.ts` 持久化 `rightSidebarTab`（`suggestions | chat`）并预留 `assistantPresentationMode`（`tabbed-rail | floating-orb`）；门诊医生右侧抽屉在 `ClinicianAssistantSidebar` 内切换「智能建议」与「AI 助手」分段页签（保持对话面板挂载不丢草稿；高危待审批卡片 `ClinicianApprovalCard` 同时原位渲染于「智能建议」顶部，医生无需切回对话页签即可直接审批或拒绝），其他岗位保持既有单对话视图。
   - 新增壳层桥接模块 `apps/web/src/shell/clinical-suggestions-bridge.ts`（Zustand 仅存客户端局部草稿镜像、撤销快照、已撤销集合、乐观态与一次性指令队列，不复制服务端状态）与纯函数对账器 `reconcileSuggestionVisualState`，严格遵守 `features/assistant` 与 `features/outpatient` 零互相导入边界。
   - `apps/web/src/features/assistant/clinical-suggestions-pane.tsx` 聚合服务端 AI 提案、随问诊病历溯源（含已撤回项）、检查结果回报后的确定性辅助检查回填卡与下一步操作卡片（更新/修订病历、更新诊断、开具处方）及确定性 CDS 排雷项，支持分域筛选、单条/批量安全项采纳、3.5 秒 Toast 撤销与复原、撤销后显式「已撤销」状态与一键「复原」按钮（含 `POST /api/agents/sessions/:sessionId/ambient-provenance` 的 `restore` 动作）、医生手改保护确认弹窗（追加/覆盖）、过敏红线拦截弹窗与手改后撤销确认弹窗。
   - `apps/web/src/features/outpatient/use-clinical-suggestions-linkage.ts` 消费桥接队列，执行四域中间区草稿写入、定位切页与撤销回滚，并实时镜像本地草稿供右侧对账：首版病历已签署且就诊进行中时，采纳病历建议会真实写入**病历修订草稿**（自动触发病历区展开修订表单并提示待签修订，仅当最新已签病历正文确实包含建议内容时才转为「已正式生效 ✓」，绝不假阳性报成功）；医生在中间区删除草稿项时卡片自动退回「待采纳」，手改参数时状态转为「已采纳（已手改）」，正式签署/确诊/签发后自动转为只读「已正式生效 ✓」。采纳动作严格只写入草稿或修订草稿，绝不自动触发 `risk: 'high-risk-write'` 正式提交。

## Alternatives considered

1. **在 SQLite 新增 `clinical_suggestions` 独立业务表**：被否决。智能建议属于医生当前接诊对话上下文内的瞬态起草辅助，复用 `pi-durable` 会话作用域 `ClinMeshClinicalSuggestionsDoc` 可自动继承会话隔离、删除清理、分支语义与 `observeCommits()` SSE 零额外轮询推送，且不侵入医院核心业务表与 `canonicalStateHash`。
2. **让 `features/assistant` 直接导入 `features/outpatient` 的草稿 hooks**：被否决。违反 Wave 2 前端单向依赖与跨特性隔离边界（`pnpm verify:boundaries` 禁止）。经 `apps/web/src/shell/clinical-suggestions-bridge.ts` 传递意图与状态镜像，同时把 TanStack Query 保持为唯一服务端事实源。
3. **直接在首期将 AI 助手改为全局悬浮球**：被否决。先以右侧双页签交付四域建议与双向联动闭环，同时通过独立组件 `ClinicalSuggestionsPane` 与 `assistantPresentationMode` 偏好位解耦容器壳层，可在不重写四域联动引擎的前提下平滑切换为悬浮球形态。

## Consequences

- **正向收益**：医生从顶栏即可直觉识别临床助手与待办建议数量，在右侧统一审阅四域建议并安全可控地双向联动中间草稿区，同时完整守住高危确认红线、体格检查防杜撰红线、过敏拦截红线与医生手改保护。
- **维护约束**：
  - 凡调整门诊病历、诊断、检验检查或处方草稿的本地存储结构或 `clinmesh-investigation-draft-changed` 通知机制时，须同步维护 `use-clinical-suggestions-linkage.ts` 与 `reconcileSuggestionVisualState`。
  - 后续演进为悬浮球助手形态时，只需替换外层布局容器消费 `assistantPresentationMode`，复用现有的 `ClinicalSuggestionsPane`、桥接 Store 与服务端 `ClinMeshClinicalSuggestionsDoc` 协议即可。
