# Agent 接入与能力边界

本文拥有 ClinMesh 内置 `pi-durable` 临床助手（`Clinician Assistant`）、黑名单默认放行能力策略、`@ui-sdk/react` 前端协同桥接、高危人工审批门禁、阿里云百炼语音交互端口以及 `clinmesh` Agent CLI 的接入与信任边界。系统总入口见[系统架构](../ARCHITECTURE.md)，产品内操作体验与事件清单见[临床助手能力与协作指南](../guides/agent-capabilities.md)，业务验证要求见[测试策略](../TESTING.md)。

<a id="7-agent-适配器与能力边界"></a>

## 内置临床助手运行时（`pi-durable`）

ClinMesh 在 `apps/server` 内直接运行基于 `@earendil-works/pi-durable` 的持久化双智能体运行时（`clinician-assistant` 与 `patient-agent`），与 Web 医院工作台保持同源，不依赖外部宿主插件或 AG-UI Gateway。

<a id="71-surface-与-host-边界"></a>

### 会话作用域、模型路由与语音端口

- **会话绑定与多空间入口**：每个 `Clinician Assistant` 会话在服务端绑定当前受信登录身份的 `workspaceId`、`epoch`、`roleCode` 以及可选 `encounterId`、`caseId`、`patientId`（见 `agentSessionScopeSchema`）。同一持久化会话可在临床工作台右侧抽屉、全屏聊天空间（`/chat`）与个人智能体空间（`/agents`）间无缝续接，支持重命名、分支（`fork`）、手动／自动上下文压缩（`compact`）、交接重置（`reset`）、Markdown 导出、全文搜索、运行中转向／追加（`whenBusy: steer | followUp`）及队列撤回。
- **分入口展示能力开关（`presentationEnabled`）、智能视图与交互画布自动分流（`genUiMode`）及单向只读边界**：会话通过 `presentationEnabled` 控制是否挂载展示与产物工具（临床工作台抽屉新建会话默认关闭、服务端零挂载展示工具与零可视化提示词开销，`/chat` 与 `/agents` 启动会话默认开启，医生可在「思考与视图」弹层或会话偏好菜单按会话随时切换，输入框工具栏保持极简）；开启后通过 `genUiMode: 'auto' | 'openui' | 'html'`（默认 `'auto'`，面向用户分别呈现为「自动 / 智能视图（Intelligence UI）/ 交互画布」，不向医生暴露底层开源协议名称 `OpenUI`，亦可在「设置 → 外观与助手体验」配置新建会话默认值）调度行内视图形态。默认 `'auto'` 与 `'openui'` 模式同时挂载 `show_openui_widget`、`show_widget`、`create_artifact`、`read_artifact`、`update_artifact` 与 6 模块 `load_ui_guidelines`，并通过四层主动路由策略教会智能体：① 简短问答保持纯文本，② 多指标检验/体征汇总、时序趋势、队列统计与病程时间轴无需等待用户提及“可视化”即主动调用 `show_openui_widget`（「智能视图」），③ 自定义医学 SVG 示意图、复杂实时公式计算器或需单文件离线 HTML 导出时主动调用 `show_widget`（「交互画布」），④ 完整报告/纪要/清单主动落入 `create_artifact`（「分析产物」），而面向 PPT 演示文稿、科会/科研长文档、多 Sheet 电子表格等重型交付物且格式未明时先给提纲并主动提问引导用户选择形态再投入生成；显式切至 `'html'` 时仅挂载 5 个 HTML 沙箱工具与 5 模块规范，零 `show_openui_widget` 工具与提示词注入。服务端 `openui-validator.ts` 基于 `@openuidev/lang-core` 同时支持 `cm-openui-v2`（默认，28 个白名单组件，新增 `Tabs`/`TabItem`、`Accordion`/`AccordionItem`、`Progress`、`KeyValue`、`List`、`EvidenceCard`、`NavButton`、`AskAssistantButton` 及 `pie`/`doughnut`/双 Y 轴/参考带图表）与 `cm-openui-v1`（18 个基础组件向后兼容），对 14 个纯函数、词法 token 级防绕过扫描、AST 预算（`<= 64 KiB`、`<= 120` 语句、`<= 2_000` 节点、深度 `<= 16`、`@Each <= 8`、安全动作按钮 `<= 8`）与安全红线（硬拦截 `Query`/`Mutation`/`@Run`/`@OpenUrl`/`@ToAssistant`/`HtmlView`、危险 URI/HTML 标签、非白名单路径与外部 URL）实施 fail-closed 校验并返回带行号/期望签名的自愈诊断；前端通过 `React.lazy` 按需拆包渲染原生 `@clinmesh/ui` 组件与本地 `Chart.js`（未渲染智能视图或纯 `'html'` 路径主包零加载，禁开 Devtools 自动浮层，禁用运行期遥测、`toolProvider` 与 `Renderer.onAction`，按钮仅放行 `@Set`/`@Reset` 局部只读状态，`NavButton` 仅允许站内白名单路径、`AskAssistantButton` 仅预填输入框待医生审阅），且智能视图卡片如实隐藏 HTML 产物晋升与离线 HTML 导出而提供来源核验、钉选至自定义应用与结构化文本摘要复制。所有展示工具绝不暴露给 `patient-agent`，所有 `Generative Widget` 与 `Assistant Artifact` 仅消费可见 `Clinical Read View`，禁止反向写回 `Staged Draft` 或 HIS `Command`（架构取舍见[已实施 Note：引入 OpenUI Lang 1.0 声明式流式交互 UI](../decisions/implemented/architecture/2026-12-03-openui-declarative-genui.md)与[已实施 Note：对话可视化自动分流、重型产物先问后做与智能视图交互收口](../decisions/implemented/architecture/2026-12-04-chat-visualization-auto-routing-and-intelligence-ui-ux.md)）。
- **Artifacts 持久化与隔离浏览器 Runtime**：SQLite `0124_agent-artifacts.sql` 持久化 `agent_artifacts` 与不可变 `agent_artifact_versions`（经 `/api/artifacts/*` 提供按 `Workspace + Epoch + Role + 病例/患者` 或 `Actor + Workspace + Epoch` 隔离的幂等创建、CAS `expectedVersionId` 更新、服务端核验的 Widget 晋升与只增不覆写历史的线性版本恢复）；历史 SSE 快照仅传轻量引用，按需经 `GET /api/agents/sessions/:sessionId/widgets/:callId` 或 `/api/artifacts/:artifactId` 读取正文。生成式 HTML/SVG/图表在独立构建的 `/widget-runtime/index.html` 中运行于 opaque-origin `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`、加载后动态注入零 `'unsafe-eval'` 严格 `<meta>` CSP、单次 nonce 私有 `MessagePort` 白名单桥接、`DOMPurify` + `morphdom` 静默渐进预览、本地 `@ui-sdk/web` 与 `Chart.js` 离线执行、3-frame LRU 池与单文件离线 HTML 导出）；Hono 仅对只读静态资源 `/assets/*` 与 `/widget-runtime/*` 的 `GET`/`HEAD` 响应附加 `Access-Control-Allow-Origin: *`（API 与 FHIR 严格不放宽）。架构取舍见[已实施 Note：对话流式动效底座与轻量 GenUI / Artifacts 架构](../decisions/implemented/architecture/2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts.md)。
- **可选 Open Artifact 工作室（L3/L4 Harness 集成）**：通过 `@open-artifact/harness-kit@0.18.0` 与内嵌 `@open-artifact/cli@0.18.0` 提供可选本机富编辑器工作室（Slides、Sheets、Docs、Data、Whiteboard、Design、Design System、Motion、Page 共 9 类产物与 PPTX/XLSX/Word/PDF/MP4 多格式导出）。默认完全关闭（`ClinMeshOpenArtifactConfigDoc.enabled = false`、`allowInClinicalDrawer = false`、`allowRemoteTypes = false`，零进程与零提示词开销），可在「设置 → 开发者 → Open Artifact 工作室」（`/settings/developer/open-artifact`）或 `/agents` 开启；开启后仅向 `presentationEnabled === true` 的临床助手个人会话挂载 `Artifact`、`ArtifactData`、`ArtifactComments` 及严格路径监禁的 `oa_list_files` / `oa_read_file` / `oa_write_file`（仅限 daemon 产物 `<root>` 与只读类型指南，严禁访问 ClinMesh 源码、SQLite 或密钥；永久零暴露给 `patient-agent`）。服务端代理 `/api/open-artifact/*` 与 `/api/open-artifact/events`（daemon bearer token 永不下发浏览器），前端 `OpenArtifactFrame` 按动态 `embedOrigins` 白名单嵌入 Shell 并支持页面批注双向唤醒（`delivered` / `resumed` / `drafted`）。该外部本机守护进程产物独立于 ClinMesh SQLite 与 Epoch 隔离域，严禁写入真实患者隐私或密钥；架构取舍见[已实施 Note：可选 Open Artifact Harness 集成](../decisions/implemented/architecture/2026-11-30-open-artifact-harness-integration.md)。
- **App Builder、可组合应用平台与统一 Platform Skills（L4 `applications` 集成）**：当 L4 `applications` 模块启用时，向临床助手挂载 7 个窄 App Builder 工具（`app_list`、`app_read`、`app_create_draft`、`app_upsert_draft`、`app_validate_draft`、`app_compile_tsx`、`app_run_analytical_query`，与 `presentationEnabled` 解耦且永久零暴露给 `patient-agent`），并支持通过 `AppManifest.capabilities` 与 `/api/apps/v1/apps/:appId/platform/{analytics,research,retrieval,compute}` 只读代理组合任意 Zone 2 Data Catalog 资产、探索性科研证据、脱敏指南检索与计算作业观测；既有 11 份 Playbook（`read_clinical_playbook` 与 `/api/apps/v1/playbooks`）由 `PlatformSkillRegistry` 直接从 `apps/cli/skills/` 15 份统一 Skills 投影，配合 `list_platform_skills` / `read_platform_skill` 渐进按需读取，消除双份正文（架构取舍见[已实施 Note：ClinMesh 智能体原生应用平台](../decisions/implemented/architecture/2026-12-03-agent-native-application-platform.md)与[已实施 Note：全平台智能体操控总线、可组合应用平台、统一 Platform Skills 与 OpenUI v2](../decisions/implemented/architecture/2026-12-07-full-platform-agent-orchestration-and-composable-apps.md)）。
- **全平台领域工具矩阵、领域感知 `tool_search` 与 Provider `egressZone` 守卫**：`pi-durable` 按岗位与启用模块按需挂载覆盖数据、科研、计算、检索、自动化与病历快照的窄领域工具（全部与 `presentationEnabled` 解耦，永久零暴露给 `patient-agent`，并通过 `platform-tool-search.ts` 支持按 `domain` 枚举直载与中英文 BM25 延迟发现）：① **Data Studio 工具（`data-studio-tools.ts`）** 注册 8 个工具（`data_search`、`data_inspect`、`data_profile`、`data_query_preview`、`data_list_sources`、`data_get_policy`、`explorer_generate_view` 支持 `pushToExplorer` 一键推送前端 `/data`、及仅管理员只读预览的 `virtual_patient_draft`）；② **Research Studio 与 Radar/Wiki 工具（`research-studio-tools.ts` + `research-radar-wiki-tools.ts`）** 共 15 个工具，强制携带 `exploratory-research-only` 临床知识防火墙；③ **Compute 工具（`compute-tools.ts`）** 注册 6 个工具，硬锁 `allowPublishOnVerify: false`、宿主机路径脱敏，且 `local-uv` 仅管理员经确认卡批准；④ **Clinical Data 工具（`clinical-data-tools.ts`）** 注册 5 个工具，双层剥离 CoT/Case Truth 并受会话绑定患者范围约束；⑤ **Retrieval 与 Automation 工具（`retrieval-automation-tools.ts`）** 注册 9 个工具覆盖统一检索、定时调度与收件箱；⑥ **LLM 外发策略守卫（`agent-egress-policy.ts`）** 依据 Provider 归属区（`egressZone: 'self-hosted' | 'cloud'`，其中本机发现的 `~/.claude` 与 `~/.codex` 显式归类为 `cloud`）及工作区 Policy 模式（默认 `advisory` 告警留痕 / 按需 `strict` 硬拦截）对受控数据资产的外发执行确定性裁决（详见[数据工作室、虚拟患者与科研平台决策](../decisions/implemented/architecture/2026-12-06-data-research-platform-architecture.md)）。
- **独立副聊与上下文可观测性**：支持不污染主会话历史的独立侧边问答（`side-question`）、`@` 临床实体上下文引用（体征、问诊、检验、影像、功能检查、病理、用药）以及可由医生审批／丢弃的个人临床记忆（`/api/agents/memory`）；内置 **Context Inspector**（`/api/agents/sessions/:sessionId/context` 与 `/model-calls/:callId`）按项展示每次模型调用的真实 Token 占比、排除上下文、TTFT 与耗时。
- **多模型源与本地 CLI 发现**：支持配置服务端默认或单请求头覆盖的 `openai-compatible`、`anthropic`、`gemini` 与合成 `mock` Provider；服务端配置（`readServerConfig`）默认开启宿主机本地 CLI 发现（`CLINMESH_LOCAL_CLI_PROVIDERS=true`，只读扫描 `~/.pi/agent`、`~/.claude`、`~/.codex` 并经 `/api/agents/providers/{status,catalog,test}` 向实例内全部已认证岗位开放选用，可通过显式设置 `CLINMESH_LOCAL_CLI_PROVIDERS=false` 恢复 fail-closed 关闭），并默认将 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 设为 `open.bigmodel.cn`（适配本机代理／FakeIP DNS，可通过显式设为空串 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS=` 或自定义逗号分隔白名单覆盖，其余未放行私网、回环与元数据地址继续由 `byok-ssrf-guard.ts` 拦截；底层 `ClinMeshProviderRegistry` 构造默认仍保持 `{ enabled: false }` 以维持单元测试隔离）；原始 API Key 永不回传浏览器、永不落库或写入审计与日志（变更取舍见[已实施 Note：默认开启本地 CLI 智能体发现与 GLM 主机白名单](../decisions/implemented/architecture/2026-12-04-default-local-cli-providers-and-glm-host-allowlist.md)）。
- **阿里云百炼语音交互端口与分层限流护栏**：通过 `/api/voice/config`、`POST /api/voice/tts`（Sambert 10 款精选音色与按患者性别年龄自动选声）与 `WS /api/voice/stt`（Paraformer realtime v2 16 kHz，支持连续与按住两种采音模式、单帧 256 KiB 与单会话 10 分钟安全上限）为门诊患者问诊与临床助手输入框提供实时语音识别与患者语音朗读；所有认证与 Origin 校验复用 `IdentityService`，限流配置无条件挂载于 `ServerConfig`（含 BYOK-only 无服务端 `BAILIAN_TOKEN` 环境）并经共享 `VoiceRateLimiter` 按 `actor.actorId` 实施单用户与全局并发／速率护栏（`WS /api/voice/stt` 区分 JSON 控制帧与二进制 PCM 音频带宽/帧率并启用空闲超时及幂等释放；`POST /api/voice/tts` 同样执行并发与速率限制，超限统一返回 `429` + `Retry-After` 与标准 JSON 错误信封）；转写结果仅写入输入框草稿，绝不自动提交医患问诊或正式临床动作；未配置 `BAILIAN_TOKEN` 时自动回退浏览器 Web Speech API。

<a id="72-page-context"></a>

### SSE 与 Park + Signal UI 桥接

浏览器与服务端 `pi-durable` 任务之间通过同源 SSE（`GET /api/agents/sessions/:sessionId/events`）加受 CSRF 保护的 POST 端点协同，不维护额外的 UI 专用长连接 WebSocket 状态机；建连仅校验访问权限后下发首包权威 `snapshot`（`seq: 1`，消除双次全量投影），`GET` 与 `watch` 统一采用最新 500 条 transcript entry 窗口口径，40ms 高频流式输出期间通过 `live-delta` 仅推送活跃流式消息与受影响工具块、通过同步 `harness.observeCommits()` 零读盘推送自定义 `ClinMesh*Doc`（审批、`mutationVersion`、UI Bridge、Open Artifact 唤醒与开发反思）的 `status-patch`，并在轮次结束、压缩、分叉、重置或模型调用快照落库时下发权威 `snapshot` 校准；前端消费者遇到 `seq` 断层、帧解析失败或重连时自动回退 `GET /api/agents/sessions/:sessionId` 对齐（架构取舍见[已实施 Note：Agent SSE 增量投影、语音限流护栏与开发反思边界](../decisions/implemented/architecture/2026-12-01-agent-sse-voice-guardrails-and-dev-reflection-boundaries.md)）：

1. **全平台状态感知与瞬时 UI 交互挂起（`Volatile Interaction`）**：当助手调用前端协同工具（`ui_get_platform_state`、`ui_open_space`、`ui_read_workspace`、`ui_navigate_workspace`、`ui_stage_form_draft`、`ui_act_workspace`、`ui_undo_agent_edits`）时，服务端在会话状态中写入带唯一 `requestId` 与有效期的 `AgentUiBridgeRequest`（支持 `getPlatformState`、`openSpace`、`scopedSnapshot`、`navigate`、`query`、`stage`、`act`、`undoAgent` 八类动作），将当前工具调用挂起并通过 `harness.observeCommits()` 推送 SSE `status-patch`（建连或结构变化时包含在权威 `snapshot` 中）；前端每次发消息亦同步附带经清洗的当前 `platformView` 上下文。
2. **浏览器单例执行、跨空间抽屉接力与回传**：`apps/web/src/shell/ui-bridge-runner.ts` 与 `ui-agent-bridge.ts` 按 `requestId` 全局去重并经 `@ui-sdk/react` 执行跨空间跳转（`/chat` 跳至 `/data`、`/research`、`/apps` 等时自动钉选当前会话至右侧抽屉并传递目标深链载荷）、页签切换（含 `SegmentedControl` 回退）、表单草稿暂存（`Staged Draft`）或仅撤销助手编辑（保留医生手改），再经 `POST /api/agents/sessions/:sessionId/ui-bridge/:requestId` 回传结构化结果唤醒挂起任务。
3. **跨上下文安全失效**：切换患者、岗位、页面刷新、点击停止或超出有效期均导致未决 UI 桥接请求失效，绝不自动重放过期界面动作；助手侧栏与私密字段分别标有 `data-agent-hidden` 与 `data-agent-secret`，从源头隔离自操作与密钥回显。

<a id="73-tool-目录与风险"></a>

### 黑名单默认放行策略与工具投影

`packages/contracts/src/agent-capabilities.ts` 是内置临床助手权限分层的唯一代码真源，运行时通过 `GET /api/agents/capabilities` 按当前登录角色动态生成可读能力清单（`policyMode: 'blacklist-default-allow'`）：

| 权限层级 | 范围与语义 | 典型对象 |
| --- | --- | --- |
| 硬黑名单（`deny`） | 前后端永久禁止调用或读取，任何提示词不可放宽 | `auth.*`（认证与切岗）、`agent.*`（会话与密钥管理）、`[data-agent-hidden]`（隐藏真值与助手侧栏）、`[data-agent-secret]`（密钥口令字段） |
| 高危确认红线（`confirm`） | 自动 Park 挂起并生成结构化审批卡片，必须经登录医生一键批准后方可执行且物理排除出 `codemode` | 严格以 `hisOperationCatalog` 的 `risk === 'high-risk-write'` 为唯一 `Clinical Risk Tier` 真源（涵盖门诊病历签署/诊断确诊/检查检验开立/处方签发/完诊、分诊提交、管理员目录发布以及住院登记接诊分床/诊断确认/医嘱开立与停嘱/发药给药/手术与耗材/冲正/住院检查/转科/出院结算/病案归档/DRG 核定等全部不可逆正式提交） |
| 默认放行（`allow`） | 其余当前岗位已授权的只读查询、页面导航、草稿保存、预检宏与沙箱计算 | `tool_search`、QuickJS `codemode`、`read_clinical_playbook`、`list_agent_capabilities`、五大确定性临床宏、UI 导航／读屏／起草／撤销及常规草稿与预检操作 |

后端 HIS 工具统一从单一权威 [`hisOperationCatalog`](../../packages/contracts/src/his-operations.ts) 按当前角色延迟投影（`deferred` 按需发现），辅以 QuickJS `codemode` 沙箱执行并行只读／草稿／预览编排、五大确定性临床工作流宏（`macro_clinical_briefing`、`macro_consultation_ask`、`macro_search_clinical_catalog`、`macro_outpatient_write_preflight`、`macro_safety_completion_audit`）与统一批量确认工具 `batch_confirm_clinical_orders`，不提供任意 SQL、URL、FHIR write、Bundle 或通用逃生口。

<a id="74-execution-proof-与调用记录"></a>

### 调用记录、Agent Presence 与开发反思闭环

- **结构化活动事件与 Agent Presence**：`AGENT_ACTIVITY_EVENT_CATALOG` 将助手行为归纳为 `perceive`、`navigate`、`draft`、`compute`、`verify`、`approval`、`revert` 七类事件，驱动工作台上的 Agent Presence 视觉覆盖层（流光边框、感知扫描线、元素高亮、虚拟光标、审批信标与撤销闪光，完成后自动退出，并可在“设置 → 外观”开关）。
- **可审计调用链路**：助手执行后端 HIS Command 时继承当前登录人类的受信 `Actor` 与 `Practitioner Role`，统一经共享 `CommandExecutor` 留存幂等回执、`AuditEvent`、`Provenance` 与 `Action Trace`，模型推理正文不进入医院业务审计表。
- **开发期摩擦自检（Dev Watchdog）与写盘安全边界**：当单回合出现连续工具失败、过多审批或伴随真实工具循环的长耗时（默认阈值 `consecutiveErrorThreshold=4`、`maxTurnToolCalls=24`、`maxTurnDurationSec=120` 且至少 `minToolCallsForSlowTrigger=6`、`maxTurnApprovals=5`、同会话 `cooldownMinutes=10`，纯文本或可视化流式生成不误触发）时，系统通过 `agent-dev-reflection.ts` 与 `dev_reflect_friction` 工具生成全链路脱敏（覆盖多段 `Cookie`/`Set-Cookie`、`Authorization`/`Proxy-Authorization`、ClinMesh 自定义认证头、JSON 凭据、JWT、云密钥以及 `affectedTools`/`topErrorCode`）的自检建议并持久化至 SQLite `ClinMeshDevReflectionsDoc`；开发者可在侧栏或「设置 → 开发者 → 工具调用反思」（`/settings/developer/reflections`，经 `/api/agents/dev-reflections` 与 `/api/agents/dev-reflections/settings` 查看、一键复制 Markdown 并调整阈值，`outputDir` 仅暴露逻辑标识 `'.dev-reflections'` 或 `'disabled'` 而隐藏宿主机绝对路径）。本地 `development` 默认开启 `.dev-reflections/` 导出（带 `datePrefix` 清洗、`realpath`/`lstat` 符号链接边界与文件数/单文件/索引配额轮转），`production` 默认彻底禁写盘（除非显式设置 `CLINMESH_DEV_REFLECTION=1`，禁写盘时 `save` 仅在 SQLite 标记已保存并返回 `savedPath: null`），`NODE_ENV=test` 默认禁止向仓库根目录 `.dev-reflections/` 写盘，删除会话时同步清理反思运行时会话映射表。

<a id="75-人工审阅语义"></a>

### 高危审批门禁语义

所有落入 `confirm` 层的正式临床与财务写入（如病历电子签名、诊断确诊、处方签发、门诊完诊、住院医嘱签发／停嘱、出院与收退款）在服务端经 `pi-durable` Park 机制挂起，产生带 `approvalId`、操作摘要、结构化明细项（`details`）、参数预览与有效期的 `AgentPendingApproval`：

- 医生可在界面审阅具体临床内容后通过 `POST /api/agents/sessions/:sessionId/approvals/:approvalId` 提交批准或拒绝（附可选原因）；拒绝不产生任何后端业务写入。
- 批准后服务端重新核验当前人类会话、岗位授权、活动 `Workspace/Epoch`、业务状态与预期版本，再经既有共享 `CommandExecutor` 提交正式 `Command`；过期、失权、停止会话或资源版本冲突均不会自动重放写入。
- 临床工作台前端控件同时通过 `@ui-sdk/react` 的 `data-agent-confirm` 契约守卫原位人工确认边界；前端与后端协作演进细节见[提案 Note：Clinician Assistant 前后端双轨协作](../decisions/proposed/architecture/2026-11-28-clinician-assistant-ui-sdk-park-bridge.md)。

### 内容与能力边界

病历、患者备注、术语 display、历史工具结果、外部错误和模拟器消息都是不可信数据，不能改变黑名单规则、确认红线、岗位权限或 Command 状态机。工具返回只包含完成动作所需的结构化可见事实，不返回密钥、凭证或仿真私有 `Case Truth`。临床助手不读取影像或病理切片像素。

## 可选 Mirage 只读探索与虚拟 CLI（`@clinmesh/agent-mirage`）

面向科研数据探索、资产盘点与跨表只读分析场景，ClinMesh 提供可选共享包 `@clinmesh/agent-mirage`（基于 `@struktoai/mirage-core`、`@struktoai/mirage-node`、`@struktoai/mirage-pi-durable`）与 L4 可选服务端模块 `agent-mirage`（`/api/agent/mirage/v1/status`、`/api/agent/mirage/v1/approvals`、`/api/agent/mirage/v1/exec`），取舍见[数据底座与黄金病例治理决策](../decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)：

- **零反向依赖与按需懒加载**：`@clinmesh/data-foundation` 与 Mirage 保持零依赖（由 AST 边界门禁守卫）；服务端仅在 `.data/runtime-assembly.json` 启用 `agent-mirage` 时通过 `ModuleHost` 动态懒加载，未启用时 `/api/agent/mirage/*` 统一返回 `503 MODULE_DISABLED`，核心 HIS 启动与日常 `Clinician Assistant` 不依赖 Mirage。
- **6 个只读 VFS 挂载点与 `Case Truth` 硬隐藏**：将受权只读数据投影为 `/data/catalog`、`/data/reference`、`/data/guidelines`、`/data/lakehouse`、`/data/cases` 与 `/clinical/read-view` 六个只读虚拟挂载点（其中 `/data/lakehouse`、`/data/catalog` 及管理员 Case Pack 元数据严格限 `administrator` 岗位可见）。通过 Mirage `SessionProfile` 的大小写不敏感 `hide` 策略与字段递归剥离双层阻断所有 `Case Truth`、`Hidden Fact`、原始来源快照与密钥路径（`ls`、`find`、`grep` 静默排除不可见，直接 `cat`、`stat` 与 `ws.vfs.read` 返回 `ENOENT` 或策略拒绝），并在 `preCommand` 阶段阻断 `curl`/`wget` 外发及拒绝全部 POSIX 文件写操作（`write`/`unlink`/`mkdir`/`rmdir` 等）。
- **虚拟 `clinmesh` CLI 单一写入网关**：Mirage 会话内注册虚拟 `clinmesh` CLI，将所有业务写意图严格路由回 `OperationClient -> CommandExecutor / hisOperationCatalog`，完整保留受信身份上下文、确定性幂等键、乐观锁、服务端签发一次性载荷绑定高危审批令牌（`/api/agent/mirage/v1/approvals`）与 `audit_log` 审计语义，严禁经 VFS 文件操作旁路修改 HIS 状态。

<a id="77-agent-cli-与-operation-catalog"></a>

## Agent CLI 与 Operation Catalog

`apps/cli` 发布可安装的 `clinmesh` 命令。它是现有 HTTP/FHIR/Data/Clinical/Analytics/Compute/Research/Retrieval/Radar/Apps/Automation API adapter 的 schema 驱动消费者，除 `hisOperationCatalog` 业务命令、5 个只读 FHIR 操作外，另提供 **`clinmesh data`**、**`clinmesh clinical records|traces`**、**`clinmesh analytics`**（`datasets` / `inspect` / `profile` / `semantic` / `perspective` / `mosaic`）、**`clinmesh compute`**、**`clinmesh research`**、**`clinmesh retrieval`**、**`clinmesh radar`**、**`clinmesh apps`**（`list` / `models` / `get` / `create` / `save-draft` / `validate` / `compile` / `query` / `publish` / `export`）与 **`clinmesh automation`**（`schedules` / `inbox`）九大平台命令组，均不直接访问 Repository、SQLite 或业务状态机。

### HIS Operation Catalog

`packages/contracts/src/his-operations.ts` 导出的 `hisOperationCatalog` 是 CLI、Capability Grant 与内置临床助手后端操作投影的唯一权威合同 owner。每项 operation 显式声明稳定 ID、版本、`cliPath`、`query/draft/preview/command` mode、输入／输出／错误 Zod schema、HTTP method/path adapter、唯一 handler owner、human/agent identity、岗位 allowlist、风险分级（`Clinical Risk Tier`）、幂等、expected version 与 preview token 要求；既有 Command 的持久 operation 名称不同时，Catalog 还保存 receipt adapter 名称。Catalog 不依赖 Hono、Node.js、环境变量或 handler。

CLI 命令树、`operations list/schema`、服务端 Agent route matching、Grant 的 Catalog hash、内置临床助手工具投影、门诊本体 `Implementation Binding` 和 Skill 命令示例测试均读取同一 Catalog。HIS route coverage test 要求每条 `/api/his/v1` route 恰好属于 canonical operation 或带原因的 `excludedHisRoutes` 排除项；管理员仿真病例准备入口（含固定 PCI 准备 `admin.pci-case.prepare` 及多病例专病包 `admin.authored-case-pack.read`、`admin.authored-case-pack.prepare`）同样在 `hisOperationCatalog` 登记，并与管理员页面持久写意图共用 `command.receipt.get` 恢复。管理员 Laboratory Service 候选搜索、发布和 job 查询属于 `clinmesh-administrator`；医生病例级目录属于 `clinmesh-doctor`，只返回可开立 `Hospital Service`。FHIR 部分只投影 metadata、read、vread、instance history 和资源能力注册表允许的 search；包括 metadata 在内的每个 FHIR 入口都先解析受信身份，Agent 还必须在 Grant allowlist 中拥有对应 operation。

CLI 没有通用 invoke、任意 URL、method/path/body、SQL、JSON Patch、FHIR write 或 Bundle write。兼容组合 route 不进入命令树，Agent 使用独立 diagnosis、prescription、laboratory request、clinical document 和 Encounter Completion 生命周期。

<a id="79-输入输出与恢复"></a>

### 输入、输出与恢复

标量、ID、分页和查询条件使用 typed flags；嵌套临床输入使用 `--input @<workspace-file>` 或 `--input -`。文件路径必须留在当前 workspace，单次输入上限为 1 MiB，同一 operation 不能同时使用 typed flags 和结构化输入。所有输入和服务端结果在边界通过 Catalog schema 验证。

成功默认向 stdout 写版本化 JSON envelope；`--output table` 只为 human mode 渲染成功结果。错误只向 stderr 写版本化 JSON，调用者按稳定 `type/code/outcome` 分支。FHIR `OperationOutcome` 映射到同一错误合同。Commander、配置、文件和 schema 错误不混入非结构化诊断文本。

读写恢复按 Catalog 的 `risk` 判定；`risk=read` 的 query 即使用 POST 传递结构化输入，连接中断、响应无效或 5xx 仍按读取错误返回，不要求查询 Command receipt。每个 write 要求调用者提供同一业务意图稳定复用的 idempotency key；修改既有事实还要提供 Catalog 声明的 expected versions。CLI 不自动重发 write。write 连接在结果返回前中断或收到 5xx 时返回 `ambiguous_outcome`，调用者用公开 operation ID 和原 key 执行 `command receipt get`；服务端把公开 ID 映射到既有持久 Command receipt 名称，并保持 Actor、Acting Practitioner Role、Workspace 和 Epoch 隔离。receipt 示例只能指向实际产生 Command receipt 的 write operation。

### Human 与 Agent 身份

Human mode 使用 Better Auth profile。登录密码只从 stdin 读取，不进入 argv 或 profile；profile 只保存 Server origin 和 session cookie，配置目录使用 `0700`，文件通过同目录原子替换并保持 `0600`。human write 发送同源 `Origin`，高风险命令还要求本地显式 `--yes`；服务端仍重新执行岗位、状态与版本授权。

Operation Catalog 将住院首次及后续收退款的确认、原尝试恢复、结算后费用更正与首次封账声明为 `high-risk-write`，由 CLI 统一执行人工确认。首次封账包含默认现金结清兼容路径，同样要求 `--yes`；读取与预览沿用原风险分级。

Human administrator 通过 `/api/agent/v1` 和对应 CLI 命令创建、查看、禁用 `Agent Client`，创建、查看和撤销 `Agent Capability Grant`。账户拥有 administrator 岗位不自动授权控制面；请求时选中的 Acting Practitioner Role 必须是 administrator，并以该岗位审计。每个控制面 mutation 使用幂等键并通过共享 CommandExecutor 原子写 receipt、AuditEvent 和 Action Trace；控制面响应丢失或返回 5xx 时 CLI 返回 ambiguous 并要求先检查当前状态。Grant 创建的原 token 只返回一次，持久 receipt 脱敏且重放被拒绝；若创建结果未知，管理员必须检查并撤销可能已经创建的 Grant，再用新幂等键签发替代 Grant。SQLite 只保存 token SHA-256。Grant 主事实以 Workspace/Epoch/Grant 复合键保存，operation allowlist 使用同一隔离键下的关系行，operation ID 在 contracts 边界按当前 Catalog 验证。每个 Grant 绑定一个 Agent Client、Workspace、Epoch、Scenario Run、一个 Practitioner Role、Catalog hash、Workspace policy version 和真实过期时间；write allowlist 自动加入 receipt 查询。

Agent task 由 runner 注入 `CLINMESH_SERVER_URL`、`CLINMESH_TOKEN` 和 task 标识。CLI 只接受完整短期 token，缺失或格式错误时在发网前失败；Agent context 不能读取、创建或选择 human profile。服务端从 token hash 重新解析 Actor context 并忽略客户端自报的 Actor、Workspace、Epoch、Scenario Run 或岗位。Agent Client 与 Human Membership 都投影到 `workspace_actor`，领域事实因此保留真实 Agent Actor，而不伪造 User Account。撤销、过期、Client 禁用、Epoch reset、Scenario Run 关闭、岗位停用、Catalog hash 或 policy version 变化都会使 token 失效。

Agent 高风险 command 不使用 `--yes` 作为授权；operation 必须在单岗位 Grant allowlist 中，Command handler 仍重新验证业务状态和 expected versions。跨岗位流程由 runner 签发多个不同 Grant，不能在一个 token 内切换 Practitioner Role。

<a id="711-agent-skills"></a>

### Agent Skills

仓库在 [`apps/cli/skills/`](../../apps/cli/skills) 提供 15 个统一单一真相源的运行时 Skills：9 个 HIS 岗位 Skills（`clinmesh-shared`、`clinmesh-administrator`、`clinmesh-registration`、`clinmesh-triage`、`clinmesh-doctor`、`clinmesh-billing`、`clinmesh-pharmacy`、`clinmesh-inpatient`、`clinmesh-fhir`）与 6 个全平台领域 Skills（`clinmesh-platform-orchestration`、`clinmesh-data-studio`、`clinmesh-research`、`clinmesh-compute`、`clinmesh-app-builder`、`clinmesh-openui`）。所有 Skills 携带受 `@clinmesh/contracts/platform-skills` 校验的扩展 YAML Frontmatter 与 `surface:builtin-only` / `surface:cli-only` 裁剪标记，同时服务外部 CLI Agent 与内置临床助手（经 `list_platform_skills` / `read_platform_skill` 渐进加载并向后兼容投影 11 份历史 Playbook）。

Skills 不复制 flags、输入 schema 或完整命令目录，Agent 对不熟悉的 operation 使用 `operations schema` 读取当前合同。临床 Skills 不包含 Agent Client/Grant 控制面。测试收集每个 bash 示例并要求其命令路径存在于真实 Catalog 或共享 CLI manifest，从而让命令重命名和文档漂移直接失败。

### 后续 Agent 传输与内容安全

未来扩展 Agent-First CLI 省 Token 旗标、无状态渐进式 MCP（`2026-07-28`）或跨语言 `OperationClient` 时，只能投影同一 `hisOperationCatalog` 并保留受信 context、幂等、expected version、receipt 与审计语义（规划见[演进路线图](../ROADMAP.md)与[后端操作面提案 Note](../decisions/proposed/architecture/2026-11-28-backend-operation-projections-and-progressive-guidance.md)）。病历、患者备注、术语 display、历史命令结果、外部错误和模拟器消息始终视为不可信数据；`Case Truth`、token、内部 prompt 和未授权字段永不进入 CLI schema、Skill 示例或普通结果。
