# Agent Note: 门诊医生紧凑患者卡片与 C1/C2 混合非模态悬浮问诊

Status: implemented

## Problem

门诊医生工作台原本将「问诊记录」作为与「病历记录」「诊断」「检验检查」「处方」并列的第 1 个主工作区页签。医生在问诊过程中需要一边与患者（含语音听写与朗读）持续对话，一边实时对照和编辑 12 项结构化门诊病历、核对诊断或开立医嘱；页签互斥迫使医生反复切换，而把实时问诊塞进最右侧的「临床助手」侧栏又会混淆医患对话与医生个人临床决策助手的边界。同时，左侧医生候诊队列卡原有宽度偏宽且展示门诊号、复制按钮及急诊四级分诊标签，占用正文空间且与顶部 `PatientBanner` 重复，缺少到诊时间与医保/自费分类的快速扫读。

## Decision

在保持原有 3 栏 HIS 网格、2 列结构化病历表单与最右侧独立「临床助手」侧栏零侵入的前提下，对门诊医生工作台实施两项重构，详细界面与流程合同见[临床 UI 设计](../../../DESIGN.md)与[门诊业务流](../../../architecture/outpatient-workflows.md)：

1. **医生左侧候诊队列紧凑三行卡片（其他岗位不变）**：`doctorQueue` 批量补充到达时间 `arrivedAt` 与结算分类 `payerType`（来源与未知值省略规则见[患者付费类型合同](../../../architecture/outpatient-workflows.md#患者卡付费类型)，模块边界取舍见[付费类型来源决策](../architecture/2026-12-10-patient-payer-type-module-boundary.md)，保留 `registrationNumber` 契约字段）。医生工作台队列列宽收窄至 `12rem`（`apps/web/src/shell/workspace-card-layout.css`），单卡采用紧凑三行排版：第一行左姓名、右 `MM-DD HH:mm` 到达时间；第二行左性别与年龄、右 `社保`/`自费` 标签与紧凑状态标签（`首诊` 等，去掉「中」字且不在普通门诊队列卡重复急诊 1–4 级分级）；第三行单行截断主诉并支持悬浮 Tooltip 展示全文。移除队列卡内的门诊号与复制按钮，保留顶部 `PatientBanner` 及分诊、药房、挂号等岗位的完整单号与复制能力。
2. **C1 收起态底部胶囊 + C2 展开态自由悬浮窗的非模态问诊**：移除 `WorkspaceTabs` 中的「问诊记录」页签，主工作区收敛为 4 个固定页签（`病历记录` → `诊断` → `检验检查` → `处方`），并将旧 `'consultation'` 视图值平滑回落到 `'record'`。诊室问诊由 `FloatingConsultationWidget`（`apps/web/src/features/outpatient/floating-consultation-widget.tsx`）与纯客户端 Zustand 状态 `useFloatingConsultationStore`（`apps/web/src/features/outpatient/floating-consultation-store.ts`）承载：
   - **默认 C1 收起态**：居中内嵌在底部操作栏（`WorkspaceActionBar` / `.clinmesh-card-action`）、与右侧「保存病历草稿」「签署病历」「完诊」按钮同行并排的语音胶囊条（`[data-consultation-pill]`），宽屏以三列对称网格居中、窄屏弹性居中换行，对病历正文零遮挡；展示最新患者回复／实时语音听写／待重试状态、`+<N> 更新` 病历直达按钮、实时语音听写开关（录音中展示临床蓝 `var(--info)` 呼吸光圈、脉冲指示点与声强微幅联动，并遵守 `prefers-reduced-motion`）与 `展开`（`aria-label="展开问诊记录"`）。独立组件回退场景保留底部悬浮定位与滚动避让。
   - **C2 展开态**：经 `usePortalContainer` 挂载于 `z-40` 层（严格低于 Dialog/AlertDialog/Popover/Tooltip 的 `z-50`）的独立非模态悬浮窗（`[data-consultation-pip]`），支持标题栏自由拖拽、右下角拖拽缩放、`左下/中下/右下` 快捷吸附、`精简`（小窗尺寸，保留全部对话可滚动）/完整切换与 `轻透` 穿看模式（默认贴边位置与轻透失焦不透明度 `15%–85%`、默认 `25%` 经 Zod 校验持久化于本机 `localStorage`，可在「设置 → 外观」调节并随「长按恢复默认」重置）；内嵌既有 `ConsultationPage`（含语音听写、朗读、重连恢复与 `@ui-sdk/react` 标记），并以病例维度在 Zustand 中保留收起/展开期间的未发送草稿。收起态与展开态互斥挂载单一语音采集实例，避免重复占用麦克风；语音模块关闭时隐藏采集与朗读入口，部署策略禁用时禁止采集和朗读，两种状态均保留文字问诊；视口宽度 `< 640px` 时自动切为底部全宽自适应，无横向溢出。
   - **Agent 导航兼容**：`ui-agent-bridge.ts` 的 `navigate('问诊记录')` 在收起态触发主区内的 `展开问诊记录` 按钮，在已展开态直接命中 `[data-consultation-pip]` 幂等返回成功。

## Alternatives considered

- **方案 A（中区右侧嵌入式伴随栏）**：虽可零重叠并排显示，但需要切割病例主卡水平宽度并在 1280px 投影下默认收起队列、退化为 1 列病历，对既有 2 列病历和响应式布局侵入面较大。
- **纯方案 C1（底部固定高度非模态抽屉弹窗）**：不占水平宽度但只能贴底纵向展开，当医生编辑病历底部字段（处置、随访）时无法拖移到左侧空白区域避让。
- **纯方案 C2（收起为可拖拽悬浮语音球）**：收起态语音球容易飘移并遮挡正文角落，且无法在收起时预览最新患者回复和自动病历更新数。
- **保留「问诊记录」页签或把患者对话并入右侧「临床助手」侧栏**：前者无法解决边问诊边录病历的反复切换；后者破坏「患者对话」与「临床决策助手」两条独立上下文及权限边界。

## Consequences

- 医生可在不离开「病历记录」「诊断」「检验检查」「处方」任一页签的前提下持续完成医患问诊、语音听写与实时对照编辑，同时右侧「临床助手」侧栏保持完全独立。
- TanStack Query 继续独占服务端病例与问诊事实；`useFloatingConsultationStore` 仅管理悬浮窗几何位置、显示偏好与按病例隔离的未发送草稿，不复制服务端状态；会话的账号、Workspace/Epoch、Actor／岗位变化及退出登录时清空问诊草稿并收起悬浮窗，保留本机外观偏好。同一会话作用域内的病例切换与收起／展开继续按病例保留未发送草稿。
- 所有引用旧「问诊记录」页签的单元测试与 Playwright 端到端回归均已迁移至非模态悬浮问诊入口，后续新增医生工作台测试应通过 `openFloatingConsultation` / `openRoleConsultationWindow` 打开诊室问诊。
