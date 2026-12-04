# Agent Note: 对话可视化自动分流、重型产物先问后做与智能视图交互收口

Status: implemented

## Problem

在完成 [引入 OpenUI Lang 1.0 声明式流式交互 UI](2026-12-03-openui-declarative-genui.md) 交付后的真实对话体验中，暴露出四类直接影响医生直觉与视觉质量的交互痛点：其一，开启可视化后提示词过于被动，模型即使面对多指标检验对比或时序趋势也不会主动生成视图，必须由用户显式要求“用可视化手段”；其二，`genUiMode` 为二元 `'html' | 'openui'` 开关且挂在聊天输入框工具栏上，既占用输入框视觉空间又直接向用户暴露了底层开源协议名称 `OpenUI`，同时未向模型说明「智能视图」「交互画布」与「分析产物／重型协作交付物（PPT/长文档/电子表格）」之间的清晰职责边界与“重型任务先问后做”的协作礼仪；其三，「思考强度」弹层底部的「思考过程呈现」分段控件使用 `ToggleGroup(variant="outline", size="sm")`，字号偏大、外框生硬，与上方柔和的 `11px` 胶囊滑块及选项卡片视觉割裂。

## Decision

部分取代 [已实施 Note：引入 OpenUI Lang 1.0 声明式流式交互 UI](2026-12-03-openui-declarative-genui.md) 中关于默认模式为 `'html'` 与输入框暴露 `OpenUI` 按钮的交互约定，保持全部既有安全红线、懒加载拆包与 `'html'` 零开销回退路径不变：

1. **升级三态 `genUiMode: 'auto' | 'openui' | 'html'` 并默认启用 `'auto'`**：在 [`openui.ts`](../../../../packages/contracts/src/openui.ts) 与 [`agent-session-service.ts`](../../../../apps/server/src/modules/agent-runtime/application/agent-session-service.ts) 中新增 `'auto'` 为新建会话默认值（`/chat` 与 `/agents` 维持 `presentationEnabled: true`，门诊临床抽屉仍默认 `presentationEnabled: false` 零开销）；`'auto'` 与 `'openui'` 同时挂载 `show_openui_widget`、`show_widget`、`create_artifact` 与 6 模块 `load_ui_guidelines`，切至 `'html'` 时仍保持零 `show_openui_widget` 工具与零提示词注入。
2. **四层主动路由与重型交付物“先问后做”提示词契约**：在 [`agent-presentation-tools.ts`](../../../../apps/server/src/modules/agent-runtime/domain/agent-presentation-tools.ts) 与 [`open-artifact-tools.ts`](../../../../apps/server/src/modules/agent-runtime/domain/open-artifact-tools.ts) 中明确教会模型四级分工：① 简短问答保持纯文本；② 多指标检验/体征对比、趋势图、队列分布与病程时间轴无需用户明说“可视化”即主动首选 `show_openui_widget`（「智能视图」）；③ 自定义医学 SVG 示意图、复杂实时公式计算器/模拟器或单文件离线 HTML 导出主动选用 `show_widget`（「交互画布」）；④ 完整独立报告/清单主动调用 `create_artifact`（「分析产物」），而面对 PPT 演示文稿、科会/科研长文档、多 Sheet 电子表格等重型交付物且格式未明时，先给精炼提纲并主动提问提供清晰选项让医生选定形态后再投入生成，且面向医生的正文与选项统一使用自然产品名称、禁止泄露 `OpenUI` 等内部技术代号。
3. **收口输入框与统一弹层视觉语言**：新增 [`assistant-segmented-control.tsx`](../../../../apps/web/src/features/assistant/assistant-segmented-control.tsx)（基于 `@clinmesh/ui` `ToggleGroup` 的 `bg-muted/65 p-0.5` 柔和凹槽与 `h-6 text-[0.6875rem]` 悬浮选中胶囊），替换 [`assistant-thinking-picker.tsx`](../../../../apps/web/src/features/assistant/assistant-thinking-picker.tsx) 与 [`assistant-preferences-menu.tsx`](../../../../apps/web/src/features/assistant/assistant-preferences-menu.tsx) 中违和的描边分段按钮；将可视化总开关与三态视图方式选择器从 [`assistant-composer.tsx`](../../../../apps/web/src/features/assistant/assistant-composer.tsx) 移入「思考与视图」弹层，并在 [`appearance-settings-page.tsx`](../../../../apps/web/src/features/settings/appearance-settings-page.tsx) 与 [`assistant-ux-storage.ts`](../../../../apps/web/src/features/assistant/assistant-ux-storage.ts) 中提供新建会话默认可视化方式配置。
4. **全量去技术名词化**：前端全部面向用户的标签、徽章、工具步骤文案、错误降级提示、钉选弹窗与引导说明将 `OpenUI` 统一替换为「智能视图」（英文 `Intelligence UI`），内部 wire 格式（`format: 'openui'`、`genUiMode: 'openui'`、`show_openui_widget`）保持向后兼容，零数据库迁移。

## Alternatives considered

- **继续保留二元 `HTML | OpenUI` 按钮在输入框工具栏**：需要医生理解并手动切换两种底层技术，既增加视觉噪音又妨碍模型在同一会话内按内容自动选择最合适的呈现方式。
- **彻底移除 `'html'` 锁定模式**：会丧失单会话一键物理卸载声明式工具链的快速回退通道；保留 `'auto' | 'openui' | 'html'` 三态既默认智能调度又保留零开销沙箱回退。
- **重型交付物（PPT/长文档）一律自动直接生成而不询问**：在用户仅表达模糊目标（如“准备科会病例讨论材料”）时容易耗时生成冗长且与预期结构不符的重型文件；先给提纲并由用户选定交付形态兼顾效率与掌控感。

## Consequences

- **体验与视觉一致性**：输入框工具栏仅保留核心操作，弹层内所有分段开关与滑块刻度统一到 `11px` / `24px` 柔和胶囊语言，用户侧零技术代号心智负担。
- **实测与回归边界**：单元测试、E2E 与实模验收覆盖三态模式切换与回退、弹层视觉一致性、多指标问题主动触发智能视图、定制图解选用交互画布以及重型汇报任务主动提问确认路径。
