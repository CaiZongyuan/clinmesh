# Agent Note: 对话流式动效底座、分入口能力隔离与轻量 Generative UI / Artifacts 架构

Status: implemented

## Problem

ClinMesh 内置基于 `pi-durable` 与 `@ui-sdk/react` 的 `Clinician Assistant`，但在同时支撑临床极速诊疗与个人分析工作台时存在五类结构性问题：

1. **多空间聊天入口割裂**：临床工作台右侧抽屉（`clinician-assistant-sidebar.tsx`）与全屏聊天空间（`spaces/chat-space.tsx`）各自维护消息渲染与交互逻辑，导致 `/chat` 缺少高危审批卡片、重试倒计时、轮次编辑分叉、服务端全文搜索及跨入口 UI 桥接提示，`WorkProcessBlock` 也只覆盖早期少量工具名称。
2. **临床极速操作与重度可视化分析的诉求冲突**：门诊与住院工作台抽屉要求低延迟、零无关工具噪声；而 `/chat`、`/agents` 与 `/research` 需要交互式图表、报告、HTML 小应用与多版本分析产物。若全入口无差别挂载 GenUI/Artifacts 工具与指南，会拖慢门诊每轮响应并干扰临床工具路由。
3. **流式输出与等待过程缺少统一动效令牌与降级体系**：原 `conversation.watch({ min: 200, max: 400 })` 节奏偏松，长文本流式输出与思考过程易跳动或撑高侧栏；动效时长散落于样式表，`AppearancePreferences` 仅有布尔 `reduceMotion`，缺少统一的语义 Motion Tokens 与三档动效控制。
4. **生成式展示产物的隔离与临床安全边界缺口**：若将模型生成的 HTML/JS 直接注入宿主 DOM 或允许产物反向写回 `Staged Draft` / HIS `Command`，会破坏临床安全隔离与人工确认边界；若首期引入独立常驻守护进程或在线 JSX 编译，则违背零常驻服务与轻量运行时预算。
5. **个人智能体空间（`/agents`）缺少产物沉淀与动态能力接线**：缺少已保存产物的集中检索与续聊回流入口，预设场景无法向 `/chat` 传递真实能力开关，能力目录为静态旧清单，且记忆停用态（`disabled`）误按丢弃过滤。

## Decision

采用零常驻强制服务、内置展示能力零新增服务端生产依赖（后续可选富编辑器集成通过硬声明 `@open-artifact/*` 工作区依赖实现，见下述部分取代说明）、全站统一语义 Token 与洁净室实现，沿两条主线交付并保持单向只读边界：

1. **共享对话底座、Motion Tokens 与流式 UX 体系**：
   - 在 [`packages/ui/src/styles.css`](../../../../packages/ui/src/styles.css) 沉淀集中式 Motion Tokens（`--cm-duration-*`、`--cm-ease-*`、`--cm-distance-*`、`--cm-blur-*`），将 [`packages/ui/src/appearance/`](../../../../packages/ui/src/appearance) 的 `reduceMotion` 无损升级为三档 `motionMode: 'system' | 'reduced' | 'full'`，并配套本地助手偏好（`assistant-ux-storage.ts`）与默认关闭的纯前端 Web Audio 柔和提示音（`assistant-sound-cues.ts`）。
   - 抽取共享渲染与交互组件（`agent-content-renderer.tsx`、`assistant-turn-components.tsx`、`work-process-block.tsx`、`tool-display-labels.ts`、`assistant-waiting-line.tsx`、`assistant-stream-motion.ts`），统一覆盖工作台抽屉与 `/chat`（补齐审批、重试、编辑分叉、全文搜索、角色隔离缓存键与 `/chat` 遇到 `pendingUiRequests` 时的工作台回跳引导）。
   - 保持现有 SSE Snapshot 协议兼容，服务端将流式快照推送窗口收紧至 `conversation.watch({ min: 90, max: 180 })`；前端叠加合成器 `translateY` 平滑跟底与 CSS Custom Highlight API `::highlight()` 增量渐显（无支持时降级为块级轻淡入）。
   - 过程与控制区支持三态步进两行思考预览窗、全量 `hisOperationCatalog` / 宏 / UI 桥 / 展示工具友好中文名与大载荷折叠、长对话轮次快速导航（`turn-nav`）、8 类降序彩色上下文条 + `≥ 75%` 一键 `/compact` 入口及分档水平思考强度滑块。
2. **分入口能力开关（`presentationEnabled`）与零开销隔离**：
   - 会话作用域新增 `presentationEnabled` 能力开关。临床工作台右侧抽屉新建会话默认 `false`（服务端零挂载展示工具、零可视化提示词注入），医生可在输入框内随时一键开启；`/chat` 与 `/agents`、`/research` 启动会话默认 `true`。关闭时仍安全渲染历史卡片元信息与“在全屏聊天中打开”入口。
   - 服务端在 [`agent-presentation-tools.ts`](../../../../apps/server/src/application/agent-presentation-tools.ts) 仅对开启该开关且属于 `Clinician Assistant` 的会话挂载 5 个只读展示工具（`load_ui_guidelines`、`show_widget`、`create_artifact`、`read_artifact`、`update_artifact`，全部声明 `callers: ['model']`，零暴露给 `patient-agent`），并内置 `Clinical Visualization Playbook` 按需加载。
3. **单向只读边界与双表版本持久化**：
   - `Generative Widget` 与 `Assistant Artifact`（含不可变 `Artifact Version`）仅消费可见 `Clinical Read View`，严禁反向写回 `Staged Draft` 或触发 HIS `Command`。
   - 新增 SQLite 迁移 [`0124_agent-artifacts.sql`](../../../../apps/server/drizzle/0124_agent-artifacts.sql)（`agent_artifacts` 与 `agent_artifact_versions`），通过 [`ArtifactService`](../../../../apps/server/src/application/artifact-service.ts) 与 `/api/artifacts/*` 路由（[`artifact-routes.ts`](../../../../apps/server/src/http/artifact-routes.ts)）在事务内执行幂等创建、CAS `expectedVersionId` 更新、服务端校验的 Widget 晋升（`promote-widget`）以及只增不覆写历史的线性版本恢复（`restore`）。
   - 可见性按 `Workspace + Epoch + Role + 绑定病例/患者`（通用会话按 `Actor + Workspace + Epoch`）授权校验；历史 SSE 快照仅投影轻量引用（`WidgetBlock` / `ArtifactBlock`），通过 `GET /api/agents/sessions/:sessionId/widgets/:callId` 与 `/api/artifacts/:artifactId` 按需读取大段内容。
4. **单一隔离浏览器 Runtime、离线导出与 Claude 风格工作区**：
   - `apps/web/vite.config.ts` 新增独立多页入口 `widget-runtime/index.html`（[`apps/web/widget-runtime/`](../../../../apps/web/widget-runtime)），由 Hono 静态托管同源分发，仅对只读静态路径 `/assets/*` 与 `/widget-runtime/*` 的 `GET`/`HEAD` 响应附加 `Access-Control-Allow-Origin: *`（API 与 FHIR 严格不放宽），以支持 `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`）在 opaque origin (`null`) 下加载本地构建产物。
   - Runtime 在加载本地构建产物后立即动态注入严格 `<meta>` CSP（零 `'unsafe-eval'`，`connect-src 'none'`，禁止外链脚本/图片/网络请求），通过单次实例 nonce 与私有 `MessagePort` 建立父子白名单通道；`streaming` 期仅用 `DOMPurify` + `morphdom` 渐进更新静态 HTML/SVG（跳过脚本执行），`ready` 后在沙箱内执行本地脚本以驱动 `@ui-sdk/web@0.1.0-beta.17` 与 `Chart.js@4.4.9`；宿主通过 3-frame LRU 池（`widget-frame-pool.ts`）控内存并仅同步 allowlisted 语义主题变量。
   - 单文件离线 HTML 导出（`artifact-export.ts`）通过 Vite 虚拟模块按需惰性加载本地 `Chart.js` UMD，剥离外部外链并内联严格 CSP、合成数据临床免责声明与数据出处元数据。
   - `/chat` 提供左聊右板可拖拽分屏 `ArtifactPanel`（Preview / 只读 Source / 按日分组线性 Version History 与 CAS Restore），工作台抽屉提供覆盖一侧的浮层面板与一键跳入 `/chat`；面板打开时输入框自动挂载可移除的聚焦产物胶囊（结构化传递 `focusedArtifact`）。`/agents` 升级为含实时能力清单、“我的产物”库、真实预设能力带入与记忆 `disabled` 态的个人智能体空间。

## Alternatives considered

- **在临床工作台抽屉默认始终开启 GenUI/Artifacts**：会增加门诊每轮工具声明与提示词开销，且容易诱发模型在简单诊疗指令中输出冗长图表，拖慢门诊节奏。
- **将 SSE 全量改写为 token-level WebSocket / delta patch 协议**：改动面广且增加长连接运维状态机；收紧现有 Snapshot 间隔配合前端合成器滑移和 `::highlight()` 渐显即可兼顾体感流畅与协议简洁。
- **在宿主 DOM / Shadow DOM 中执行生成 JS 或引入独立 Open Artifact 守护进程 / Sandpack**：宿主 DOM 执行破坏隔离红线；在线 JSX 编译违背轻量包体积约束，内置临床只读展示继续坚持零常驻强制服务（后续针对 `/chat` 与 `/agents` 富编辑器需求已以默认关闭的可选外部守护进程形态落地，见 [可选 Open Artifact Harness 集成](2026-11-30-open-artifact-harness-integration.md)）。
- **允许 Artifact 内部交互直接写回 `Staged Draft` 或触发临床写操作**：破坏“展示投影与临床写入单向隔离”的医疗安全边界，易引入隐式越权与盲点确认。
- **在 Source 页签提供在线代码编辑器并保存人工修改**：增加重型编辑器依赖及破坏运行时的风险，偏离临床医生通过自然语言迭代产物的核心交互。

## Consequences

- **性能与包体积实测**：内置轻量 Generative UI / Artifacts 主线本身零新增服务端生产依赖；前端 `apps/web` 新增 4 个运行时依赖（`@ui-sdk/web`、`chart.js`、`dompurify`、`morphdom`）。生产构建 `dist/widget-runtime/index.html` 为 `0.56 kB`（`0.33 kB` gzip）、`widgetRuntime.js` 为 `275.98 kB`（`95.93 kB` gzip）、`widgetRuntime.css` 为 `87.25 kB`（`11.95 kB` gzip）、共享 `@ui-sdk/core` chunk 为 `221.74 kB`（`76.61 kB` gzip），离线导出用 Chart.js UMD 独立惰性拆分为 `206.79 kB`（`70.23 kB` gzip，首屏不加载）。
- **部分取代说明（与 Open Artifact Harness 集成的关系）**：本记录早期关于“零新增服务端生产依赖 / 不引入 Open Artifact 守护进程”的口径已由 [可选 Open Artifact Harness 集成（9 大富编辑器与双向评论唤醒）](2026-11-30-open-artifact-harness-integration.md) 部分取代——因服务端与前端静态导入 `@open-artifact/harness-kit` 与 `@open-artifact/protocol`，`apps/server/package.json`（含 `@open-artifact/{cli,harness-kit,protocol}`）与 `apps/web/package.json`（含 `@open-artifact/harness-kit`）现将其作为正式 `dependencies` 声明；但外部守护进程与二进制运行时仍保持默认关闭、按需启用，且在未启用或缺失外部进程时优雅降级，本记录确立的内置单向只读 Widget / SQLite Artifact 沙箱隔离边界继续有效。
- **`#621` 未落地项显式收口**：原 [Issue #621](https://github.com/CaiZongyuan/clinmesh/issues/621) 讨论的三项延伸内容明确移出范围并在此收口，不作为隐性遗留项滞留：① 独立 CLI 可视化 Skill（交互式可视化已由内置 `Clinician Assistant` 的 5 个展示工具直接承载，无须额外派生 CLI Skill）；② 3 个可视化基准评测场景（不纳入 `#621` 交付范围）；③ 前后性能基线对比报告（流式 SSE 性能专项优化统一归口至 [Issue #627](https://github.com/CaiZongyuan/clinmesh/issues/627) 追踪）。
- **已验证的安全边界与诚实限制**：真实 Chromium Playwright 回归验证了 opaque-origin `<iframe sandbox="allow-scripts">` 阻断父 DOM、`document.cookie`、`localStorage`、`fetch` 外连、外部 `<script>`/`<img>`/`<a>` 加载及伪造 `postMessage` 高度攻击，同时正常执行本地 `Chart.js` 与 `@ui-sdk/web` 组件。需持续明确：浏览器 iframe sandbox/CSP 无法硬性抢占恶意脚本的无限循环 CPU，且当前能力仅面向去标识合成临床数据。
- **渐进降级兼容**：`::highlight()` 在不支持 CSS Custom Highlight API 的浏览器中自动降级为块级轻淡入；静态路径 CORS 规则仅限无凭证的 `/assets/*` 与 `/widget-runtime/*` `GET`/`HEAD`，后续维护切勿扩大至 `/api/*` 或 `/fhir/*`。
