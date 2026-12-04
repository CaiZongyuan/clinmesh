# Agent Note: 引入 OpenUI Lang 1.0 声明式流式交互 UI 并保持 Artifacts 与临床安全边界

Status: implemented

## Problem

ClinMesh 既有轻量化 Generative UI / Artifacts 体系（见 [对话流式动效底座、分入口能力隔离与轻量 Generative UI / Artifacts 架构](2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts.md)）以隔离 `<iframe sandbox="allow-scripts">` 渲染自由 HTML/SVG/JS 小组件，但在临床日常对话内交互展示上仍存在四类瓶颈：

1. **流式生成期交互可用性与载荷体积偏重**：HTML + 内联 `<style>` + `<script>` 模板样板字符较多，且在 `streaming` 阶段为了安全必须跳过 `<script>` 执行，图表与筛选控件需待整段 HTML 闭合后才可渲染。
2. **原生视觉一致性与跨主题适配成本**：沙箱内生成的自写 HTML 容易出现字体、间距、暗色模式对比度、窄栏溢出或缺失值补零等风格漂移，难以像原生临床组件那样稳定复用 `@clinmesh/ui` 语义 Token 与无障碍交互。
3. **能力演进与存量保护的平衡**：自由 HTML/SVG、多版本持久化 `Assistant Artifact`（SQLite `agent_artifacts`）与离线单文件 HTML 导出仍不可替代；引入声明式 UI 不能破坏历史消息回放、不能强迫瞬时对话小组件晋升为文件型产物、也不能在临床抽屉关闭或默认路径下增加包体积与提示词成本。
4. **第三方运行时的供应链与临床安全红线**：`@openuidev/lang-core@1.2.0` 默认含 `postinstall` PostHog 安装遥测，`@openuidev/react-lang@1.2.0` 在 `development` 环境默认自动挂载 `<OpenUIDevtools>` 浮层，且 OpenUI Lang 原生语法支持 `Query()`/`Mutation()`/`@OpenUrl`/`@ToAssistant` 等远程或越权调用，必须严格收敛为单向只读局部交互子集。

## Decision

在保留 `show_widget`（隔离 HTML 沙箱）、`agent_artifacts` 多版本持久化与离线 HTML 导出零退化的前提下，按 **opt-in（默认 `'html'`，支持会话级一键切换与即时回退）** 原则落地 OpenUI Lang 1.0 首期纵向切片（P0–P2，关联 Issue `#650`）：

1. **共享契约单一真相源与向后兼容（[`packages/contracts/src/openui.ts`](../../../../packages/contracts/src/openui.ts)）**：
   - 保持 `@clinmesh/contracts` 纯 Zod 零 `@openuidev/*` 依赖，导出 `OPENUI_LIBRARY_VERSION = 'cm-openui-v1'`、`widgetFormatSchema`（`'html' | 'openui'`）、`genUiModeSchema`（`'html' | 'openui'`）、`OPENUI_BUDGETS`（单程序 `<= 64 KiB`、`<= 120` 语句、`<= 2_000` AST 节点、嵌套深度 `<= 16`、数组 `<= 200`、单字符串 `<= 4_000`、`@Each <= 8`）、18 个临床白名单组件定义工厂、14 个安全纯函数白名单与 3 个局部只读动作（`Action` / `@Set` / `@Reset`）。
   - [`agent-sessions.ts`](../../../../packages/contracts/src/agent-sessions.ts) 与 [`artifacts.ts`](../../../../packages/contracts/src/artifacts.ts) 保持严格向后兼容：`type: 'widget'` 块新增可选 `format`（缺省等价 `'html'`）、`libraryVersion`、`previewProgram`（严禁把 DSL 伪装进 `previewHtml`）；`widgetContentResponseSchema` 保留 `html: z.string()` 并追加可选 `format`/`program`/`libraryVersion`；`uiGuidelineModuleSchema` 新增 `'openui'`；会话元数据持久化可选 `genUiMode`（默认 `'html'`）。
   - **纯瞬时行内视图边界（无 SQLite 迁移）**：OpenUI 定位为对话内流式声明式视图，首期不扩展 `artifactKindSchema`、不新增 SQLite 迁移；`POST /api/artifacts/from-widget` 对 `format === 'openui'` 显式返回 `400 ARTIFACT_INVALID`，前端 OpenUI 卡片如实隐藏“保存为 HTML 产物”与“离线 HTML 导出”，改提供来源核验、结构化文本摘要复制与修复入口。
2. **服务端安全校验器、窄工具挂载与引用化 SSE（[`apps/server/src/modules/agent-runtime/`](../../../../apps/server/src/modules/agent-runtime)）**：
   - 新增纯领域校验模块 [`openui-validator.ts`](../../../../apps/server/src/modules/agent-runtime/domain/openui-validator.ts)，基于 `@openuidev/lang-core@1.2.0` 执行 `partial` / `final` 两阶段原始文本 + AST + 白名单与资源预算校验：先于分词拦截 Markdown 代码块围栏（```` ``` ````）与 OpenUI 多段分帧标记（`]]>openui:` / `]]>`）以杜绝解析器差异绕过，并 fail-closed 拦截未注册组件、非 `Col` 根节点、嵌套 `@Each`、`__proto__`/`prototype`/`constructor` 原型链属性访问、`Query`/`Mutation`/`@Run`/`@OpenUrl`/`@ToAssistant`/`HtmlView`、非 `Action([@Set/@Reset])` 的任意旧式动作对象、非有限数值、`<script>`/`javascript:`/`data:text/html` 与外部 `http(s)://` URL，按需生成精简 `cm-openui-v1` 规范指南。
   - [`agent-presentation-tools.ts`](../../../../apps/server/src/modules/agent-runtime/domain/agent-presentation-tools.ts) 将指南工具拆分为 `clinmesh-presentation-guidelines-html`（仅含 5 个 HTML 模块，工具 schema 与描述中零 `'openui'` 字面量）与 `clinmesh-presentation-openui`（含 `'openui'` 模块与窄工具 `show_openui_widget`），两者互斥按会话能力装配：仅当 `kind === 'clinician-assistant' && presentationEnabled && genUiMode === 'openui'` 时挂载 OpenUI 扩展与提示词；当 `presentationEnabled === false` 或 `genUiMode === 'html'` 时，零 OpenUI 工具、零 OpenUI schema/提示词注入、`patient-agent` 永久零工具。
   - [`agent-session-service.ts`](../../../../apps/server/src/modules/agent-runtime/application/agent-session-service.ts) 在流式期通过 `type: 'widget'` 下发有界 `previewProgram`，终态保持严格轻引用（零大载荷驻留 SSE snapshot），并复用既有 `GET /api/agents/sessions/:sessionId/widgets/:callId` 鉴权端点（`Workspace + Epoch + Role + Actor` 隔离）。
3. **供应链阻断、前端惰性原生注册表与严格隔离（[`apps/web/src/features/assistant/openui/`](../../../../apps/web/src/features/assistant/openui)）**：
   - 在 [`pnpm-workspace.yaml`](../../../../pnpm-workspace.yaml) catalog 锁定 `@openuidev/lang-core@1.2.0` 与 `@openuidev/react-lang@1.2.0`（均 MIT），并显式设置 `allowBuilds['@openuidev/lang-core']: false` 永久阻断 `postinstall` PostHog 遥测脚本。
   - 通过 [`lazy-openui-renderer.tsx`](../../../../apps/web/src/features/assistant/openui/lazy-openui-renderer.tsx) 在动态 `import('./openui-renderer.tsx')` 前置写入 `globalThis[Symbol.for('openui.devtools.autoMount')] = true` 彻底关闭开发态 Devtools 浮层注入，并使整个 OpenUI 引擎与 Chart.js 完全拆离主包。
   - [`openui-library.tsx`](../../../../apps/web/src/features/assistant/openui/openui-library.tsx) 与 [`openui-chart.tsx`](../../../../apps/web/src/features/assistant/openui/openui-chart.tsx) 基于 `@clinmesh/ui` 原语（零裸表单元素、零硬编码 hex 颜色，全量通过 `lint:ui-consistency`）与本地 `Chart.js` 实现 18 个 `cm-openui-v1` 组件，明确保留单位、参考上下限虚线、异常值高亮、缺失值 `"暂无记录"` 与情景假设警示；`Button` 仅在全部步骤属于 `set`/`reset` 时触发局部状态更新。
   - [`openui-renderer.tsx`](../../../../apps/web/src/features/assistant/openui/openui-renderer.tsx) 强制传递 `toolProvider={null}`、`publishObservability={false}` 与全拒绝 `onAction`，叠加客户端前置 AST 守卫、React Error Boundary、`sessionId:callId` 独立状态键、流式防闪烁保留与不兼容 `libraryVersion` 文本摘要降级；[`generative-widget.tsx`](../../../../apps/web/src/features/assistant/generative-widget.tsx) 按 `block.format === 'openui'` 惰性切换渲染器且不占用 HTML 3-frame iframe LRU 配额。
   - 在输入框与会话偏好菜单中提供一键 `HTML` / `OpenUI` 切换与即时回退入口，持久化至会话元数据并在工作台抽屉与 `/chat` 保持一致体验。

## Alternatives considered

- **直接复用 `show_widget` 扩展为联合入参（`html | program`）**：会弱化工具参数窄 schema 语义并增加模型误填交叉字段的概率；独立的 `show_openui_widget` 保持窄 schema、清晰审计轨迹，且可在 `genUiMode === 'html'` 时物理零挂载，同时前后端仍共享同一 `type: 'widget'` 投影块与鉴权读取端点。
- **首期将 `'openui'` 加入 `artifactKindSchema` 并新增 SQLite 迁移**：OpenUI 类似流式对话内 Intelligent UI，强行将其纳入面向持久化文档/HTML 的 `agent_artifacts` 会引入版本升级兼容与导出语义歧义；保持“OpenUI 专注对话内流式原生交互，HTML Sandbox / Artifacts 负责持久沉淀与离线导出”的职责边界更清晰，零数据库迁移风险。
- **直接将默认渲染模式切换为 `'openui'`**：在未经实模大样本长周期评估前直接翻转默认模式存在模型语法合规波动风险；以 `genUiMode: 'html'` 为默认、允许单会话一键开启并随时回退是最稳妥的渐进演进路径。
- **引入 OpenUI `Query()`/`Mutation()` 作为前端直连数据通道**：违背 ClinMesh 单向只读展示投影与高危操作审批边界，首期通过服务端与客户端双层 AST 校验彻底阻断，多页应用的数据绑定已由 [智能体原生应用平台决策](2026-12-03-agent-native-application-platform.md) 经声明式 `Analytical Query` 独立落地。

## Consequences

- **受控本地基准实测（纯合成确定性输入，非真实模型端到端性能或计费结论）**：针对 3 个等价合成临床场景（血压/代谢趋势图、可筛选排序检验对比表、随访时间线与情景规划器），OpenUI 载荷总计 `5,219 B` 对比等价 HTML `8,254 B`（总计减少 `36.8%`，三场景分别 `-55.5%` / `-27.1%` / `-29.9%`）；服务端 `validateClinMeshOpenUiProgram` 200 次预热本地校验延迟 `P50 = 0.12–0.17 ms`、`P95 = 0.29–0.37 ms`；按需 `load_ui_guidelines(['openui'])` 指南体积 `5,411 B`，而 `genUiMode === 'html'` 路径提示词与工具 schema 增量均为 `0 B`。
- **生产构建拆包与关闭路径零增量**：`apps/web` 生产构建将 OpenUI 完整拆分为惰性异步 chunk：`openui-guard-*.js`（`88.91 kB` 原始 / `31.30 kB` gzip）与 `openui-renderer-*.js`（`45.97 kB` 原始 / `15.77 kB` gzip），合计 `134.87 kB` 原始 / `47.07 kB` gzip（另有与 `/widget-runtime` 复用的惰性 `chart-*.js` `204.87 kB` 原始 / `70.20 kB` gzip，仅在首张 OpenUI 图表渲染时按需加载）；校验确认 `main-*.js` 零 `@openuidev/*`、`parseExpression`、`createLibrary`、`publishObservability` 或图表渲染符号泄漏，关闭或 HTML-only 路径浏览器零拉取 `openui-*.js` chunk。
- **安全与回归保障**：单元、服务端集成与真实 Chromium Playwright E2E 验证覆盖 3 个临床场景的本地控件（`Select`、`Checkbox`、`Slider`、`Button`）零网络交互、跨 `sessionId:callId` 状态隔离、亮/暗主题与 390px 窄屏零横向溢出、24 项恶意/解析器差异/超预算 DSL fail-closed 双层拦截、`OpenUiErrorBoundary` 异常隔离恢复、403 跨角色隔离、`genUiMode` 跨 `fork`/`compact`/`reset` 传播、拒绝 OpenUI 晋升 HTML Artifact、Patient Agent 零工具以及既有 HTML 沙箱/离线导出/Artifacts 工作区零退化。
- **回退策略与已知限制**：单会话随时可点击输入框 `OpenUI`/`HTML` 按钮或偏好菜单切回 `'html'`，立即卸载 `show_openui_widget` 与 OpenUI 提示词，同时历史已生成的 OpenUI 卡片仍可只读浏览；若未来调整 `cm-openui-v1` 组件签名，必须递增库版本号并保留旧版本安全摘要降级路径。后续将默认模式升级为 `'auto'` 自动分流、隐藏开关至思考弹层与设置页并统一面向用户命名为「智能视图（Intelligence UI）」的演进见部分取代记录[已实施 Note：对话可视化自动分流、重型产物先问后做与智能视图交互收口](2026-12-04-chat-visualization-auto-routing-and-intelligence-ui-ux.md)。
