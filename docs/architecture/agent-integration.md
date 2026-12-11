# Agent 接入与能力边界

本文拥有 ClinMesh 内置 `pi-durable` 临床助手（`Clinician Assistant`）、黑名单默认放行能力策略、`@ui-sdk/react` 前端协同桥接、高危人工审批门禁、供应商中立语音交互端口以及 `clinmesh` Agent CLI 的接入与信任边界。系统总入口见[系统架构](../ARCHITECTURE.md)，产品内操作体验与事件清单见[临床助手能力与协作指南](../guides/agent-capabilities.md)，业务验证要求见[测试策略](../TESTING.md)。

<a id="7-agent-适配器与能力边界"></a>

## 内置临床助手运行时（`pi-durable`）

ClinMesh 在 `apps/server` 内直接运行基于 `@earendil-works/pi-durable` 的持久化双智能体运行时（`clinician-assistant` 与 `patient-agent`），与 Web 医院工作台保持同源，不依赖外部宿主插件或 AG-UI Gateway。

`live` 每次启动在 `Harness.open()` 之前隔离全部已有持久会话及子任务。主库执行中变更和免审批提议先完成自身恢复，随后在读取边界按完整持久化 schema 解析元数据（含临床指令、展示开关、时间与 fork 信息），使用解析结果核查索引、患者／病例／就诊和主体／岗位绑定、变更／所属组／第 ② 档提议的完整复合引用及未决收集意图；通过者重新装载任务后恢复运行，失败者持久隔离。患者代理的索引缺项或错指不能触发自动替换：创建前同时核对既有索引和持久会话记录，事务内禁止覆盖历史索引。引用只来自经 schema 校验的目录请求与成功响应及受信临床上下文，不从模型文字猜编号；fork（含空历史）在创建会话与索引的同一事务内保留继承证据，患者代理共用引用登记。提交与登记之间的崩溃只能按可信原回执补齐，不能重发命令。对象关闭、修订变化或提议已执行不等于缺失，登录过期沿用实时鉴权，不清除或伪造隔离。

会话列表、详情与 SSE 快照的 `session.recovery` 返回 `ready`、`pending` 或 `unrecoverable` 及稳定原因。不可恢复会话的执行入口返回 `409 AGENT_SESSION_UNRECOVERABLE`，待核查入口返回 `409 AGENT_SESSION_RECOVERY_PENDING`；历史按原权限可读，新对话可执行，当前侧栏与全屏聊天只提供新建对话提示；选文追问、画布待办发送及上下文压缩／重置／配置均随只读状态隐藏，已打开的侧问关闭，上下文检查器保留查阅和刷新。历史菜单与全屏历史列表按每条记录的恢复状态隐藏重命名、删除和分支等写入口，关闭已打开的重命名或删除确认；控制器按目标会话编号复核恢复状态。非法展示字段只在只读响应中采用经 schema 校验的安全缺省值，历史搜索使用同一安全摘要匹配并生成片段，原始元数据及隔离判定保持持久。模型、HIS、UI／审批信号、等待、睡眠、后台和子任务均受同一 Storage 门禁，不能用新对话的全局调度绕过。没有完整性证据的旧 live 元数据不能续跑，`sandbox` 保留原恢复行为。文件配对、离线转换和成套恢复合同见[存储与事务](storage.md#database-operations)，取舍见[会话引用核查决策](../decisions/implemented/architecture/2026-12-10-session-clinical-references-and-resume-checks.md)。

<a id="71-surface-与-host-边界"></a>

### 会话作用域、模型路由与语音端口

- **会话绑定与多空间入口**：每个 `Clinician Assistant` 会话在服务端绑定当前受信登录身份的 `workspaceId`、`epoch`、`roleCode` 以及可选 `encounterId`、`caseId`、`patientId`（见 `agentSessionScopeSchema`）。同一持久化会话可在临床工作台右侧抽屉、全屏聊天空间（`/chat`）与个人智能体空间（`/agents`）间无缝续接，支持重命名、分支（`fork`）、手动／自动上下文压缩（`compact`）、交接重置（`reset`）、Markdown 导出、全文搜索、运行中转向／追加（`whenBusy: steer | followUp`）及队列撤回。
- **分入口展示能力开关（`presentationEnabled`）与单向只读边界**：会话通过 `presentationEnabled` 控制是否挂载展示与产物工具：临床工作台抽屉新建会话默认关闭（服务端零挂载展示工具、零可视化提示词开销），`/chat` 与 `/agents` 启动会话默认开启，医生可按会话随时切换。开启后仅向 `Clinician Assistant` 挂载 5 个 `callers: ['model']` 展示工具（`load_ui_guidelines`、`show_widget`、`create_artifact`、`read_artifact`、`update_artifact`），绝不暴露给 `patient-agent`；所有 `Generative Widget` 与 `Assistant Artifact` 仅消费可见 `Clinical Read View`，禁止反向写回 `Staged Draft` 或 HIS `Command`。
- **Artifacts 持久化与隔离浏览器 Runtime**：SQLite `0124_agent-artifacts.sql` 持久化 `agent_artifacts` 与不可变 `agent_artifact_versions`（经 `/api/artifacts/*` 提供按 `Workspace + Epoch + Role + 病例/患者` 或 `Actor + Workspace + Epoch` 隔离的幂等创建、CAS `expectedVersionId` 更新、服务端核验的 Widget 晋升与只增不覆写历史的线性版本恢复）；历史 SSE 快照仅传轻量引用，按需经 `GET /api/agents/sessions/:sessionId/widgets/:callId` 或 `/api/artifacts/:artifactId` 读取正文。生成式 HTML/SVG/图表在独立构建的 `/widget-runtime/index.html` 中运行于 opaque-origin `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`、加载后动态注入零 `'unsafe-eval'` 严格 `<meta>` CSP、单次 nonce 私有 `MessagePort` 白名单桥接、`DOMPurify` + `morphdom` 静默渐进预览、本地 `@ui-sdk/web` 与 `Chart.js` 离线执行、3-frame LRU 池与单文件离线 HTML 导出）；Hono 仅对只读静态资源 `/assets/*` 与 `/widget-runtime/*` 的 `GET`/`HEAD` 响应附加 `Access-Control-Allow-Origin: *`（API 与 FHIR 严格不放宽）。架构取舍见[已实施 Note：对话流式动效底座与轻量 GenUI / Artifacts 架构](../decisions/implemented/architecture/2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts.md)。
- **可选协作画布插件（`collaboration-canvas`，L4 可选插件）**：已从 `agent-runtime` 迁出为独立可物理删除的 L4 可选插件（`apps/server/src/modules/collaboration-canvas/` 与 `apps/web/src/plugins/collaboration-canvas/`，`@open-artifact/*` 为服务端 `optionalDependencies` 并按需动态加载），通过 `@open-artifact/harness-kit@0.18.0` 与内嵌 `@open-artifact/cli@0.18.0` 提供 9 类富编辑器产物（Slides、Sheets、Docs、Data、Whiteboard、Design、Design System、Motion、Page）与多格式导出。各预设默认关闭（禁用时 `/api/open-artifact/*` 返回 `503 MODULE_DISABLED`，未安装插件目录时尝试启用返回 `PLUGIN_NOT_INSTALLED`，零进程与零提示词开销），需在部署策略允许 `plugin-write-business-db` 后启用插件，并在「设置 → 开发者 → 协作画布」（`/settings/developer/canvas`）或 `/agents` 开启工作区开关（导出同时受 `local-file-export` 策略约束）；开启后仅向 `presentationEnabled === true` 的临床助手个人会话挂载 `Artifact`、`ArtifactData`、`ArtifactComments` 及严格路径监禁的 `oa_list_files` / `oa_read_file` / `oa_write_file`（仅限 daemon 产物 `<root>` 与只读类型指南，严禁访问 ClinMesh 源码、SQLite 或密钥；永久零暴露给 `patient-agent`）。服务端代理 `/api/open-artifact/*` 与 `/api/open-artifact/events`（daemon bearer token 永不下发浏览器），前端 `OpenArtifactFrame` 按动态 `embedOrigins` 白名单嵌入 Shell 并支持页面批注双向唤醒（`delivered` / `resumed` / `drafted`）。该外部本机守护进程产物独立于 ClinMesh SQLite 与 Epoch 隔离域，严禁写入真实患者隐私或密钥；架构取舍见[可选 Open Artifact Harness 集成](../decisions/implemented/architecture/2026-11-30-open-artifact-harness-integration.md)与[可选插件迁出与预设默认状态统一](../decisions/implemented/architecture/2026-12-08-optional-plugins-extraction-and-preset-defaults.md)。
- **独立副聊与上下文可观测性**：支持不污染主会话历史的独立侧边问答（`side-question`）、`@` 临床实体上下文引用（体征、问诊、检验、影像、功能检查、病理、用药）以及可由医生审批／丢弃的个人临床记忆（`/api/agents/memory`）；内置 **Context Inspector**（`/api/agents/sessions/:sessionId/context` 与 `/model-calls/:callId`）按项展示每次模型调用的真实 Token 占比、排除上下文、TTFT 与耗时。
- **多模型源、服务端加密凭据、部署策略与统一用量记账**：支持配置服务端默认或个人加密凭据提供的 `openai-compatible`、`anthropic`、`gemini` 与合成 `mock` Provider；个人模型与语音 API Key 经 `/api/settings/v1/credentials/*` 加密存于服务端 `.data/server-credentials.enc.json`（浏览器零密钥存储），所有院外模型调用、BYOK 密钥、云语音／浏览器语音及宿主机本地 CLI 发现（默认关闭 `CLINMESH_LOCAL_CLI_PROVIDERS=false`）统一受 8 项 `deploymentPolicy` 守卫（关闭时返回 `403 DEPLOYMENT_POLICY_DISABLED`；关闭 `external-llm` 时仍放行 `CLINMESH_ON_PREM_LLM_ENDPOINTS` 登记的院内端点）；内置助手主对话、多步工具循环、压缩、侧边追问、连通性测试及 BYOK 调用统一接入 `ModelUsageService` 账本并受双层 `ModelUsageControl` 配额约束（原始 API Key 永不回传浏览器、永不落库或写入审计与日志）。
- **供应商中立语音与分层护栏**：可选 `voice` 插件通过 `SttProviderPort`、`SttSession` 与 `TtsProviderPort` 提供职工配置 HTTP、识别 WS 和 WAV 合成 HTTP；模块端口、可选装配类型与浏览器仅消费 `server` / `web-speech` / `unavailable`、分别可用的识别与合成能力、通用音色及支持选项。当前云适配器封装 Paraformer realtime v2 16 kHz、Sambert 协议、十种音色映射及按患者性别年龄选声；院内适配器消费登记的 speech 端点，分别支持 FunASR 2pass 的在线增量与离线修订、CosyVoice SFT 的表单与 PCM 转 WAV，通用消费者无需供应商分支。院内端点和认证只来自服务端配置，实际 DNS 地址受守卫且不跟随重定向；部署版本与音色范围见[院内语音配置](../guides/deployment.md#院内语音funasr-2pass-与-cosyvoice)。服务端环境变量和加密个人凭据继续生效，live 拒绝请求或个人凭据中的 workspace，凭据不回传浏览器。配置未知、读取失败或插件关闭均不启动浏览器回退，云端和浏览器出口继续受部署策略保护，院内能力不受云总开关误挡，live 插件默认关闭。Cookie、可信来源、单帧与会话上限、音频和控制帧限流、TTS 并发与租约幂等释放合同不变。
- **句段与人工口述边界**：识别回调及 wire 的临时文本、最终提交均携带稳定会话内标识、原文本、上游 `finalized` 与 `timing`。已知时间只接受本音频会话内合法相对整数毫秒；缺失或非法时间标为 `unknown`，不携带起止值。连续模式逐句提交，按住口述只向人工输入提交一次合并文本，逐句状态保持独立。停止、结束超时、上游断连及浏览器本地停止兜底保留已收到的未定稿尾句；这些文本可进入医生本人的问诊输入和助手草稿，但未定稿或时间未知的原句段均不具备环境听写事实或查体出处资格，人工编辑不能提升原出处资格。显式取消、切患者及卸载丢弃未提交输入；传输中断不恢复从未送达的文本，不保存音频。协议取舍见[语音端口与句段出处决策](../decisions/implemented/architecture/2026-12-10-neutral-voice-ports-and-segment-provenance.md)。

<a id="72-page-context"></a>

### SSE 与 Park + Signal UI 桥接

浏览器与服务端 `pi-durable` 任务之间通过同源 SSE（`GET /api/agents/sessions/:sessionId/events`）加受 CSRF 保护的 POST 端点协同，不维护额外的 UI 专用长连接 WebSocket 状态机；建连仅校验访问权限后下发首包权威 `snapshot`（`seq: 1`，消除双次全量投影），`GET` 与 `watch` 统一采用最新 500 条 transcript entry 窗口口径，40ms 高频流式输出期间通过 `live-delta` 仅推送活跃流式消息与受影响工具块、通过同步 `harness.observeCommits()` 零读盘推送自定义 `ClinMesh*Doc`（审批、`mutationVersion`、UI Bridge、Open Artifact 唤醒与开发反思）的 `status-patch`，并在轮次结束、压缩、分叉、重置或模型调用快照落库时下发权威 `snapshot` 校准；前端消费者遇到 `seq` 断层、帧解析失败或重连时自动回退 `GET /api/agents/sessions/:sessionId` 对齐（架构取舍见[已实施 Note：Agent SSE 增量投影、语音限流护栏与开发反思边界](../decisions/implemented/architecture/2026-12-01-agent-sse-voice-guardrails-and-dev-reflection-boundaries.md)）：

1. **瞬时 UI 交互挂起（`Volatile Interaction`）**：当助手调用前端协同工具（`ui_read_workspace`、`ui_navigate_workspace`、`ui_stage_form_draft`、`ui_act_workspace`、`ui_undo_agent_edits`）时，服务端在会话状态中写入带唯一 `requestId` 与有效期的 `AgentUiBridgeRequest`（支持 `scopedSnapshot`、`navigate`、`query`、`stage`、`act`、`undoAgent` 六类动作），将当前工具调用挂起并通过 `harness.observeCommits()` 推送 SSE `status-patch`（建连或结构变化时包含在权威 `snapshot` 中）。
2. **浏览器本地执行与回传**：`apps/web/src/shell/ui-agent-bridge.ts` 经 `@ui-sdk/react` 在当前工作台执行作用域内读取、页签切换、表单草稿暂存（`Staged Draft`）或仅撤销助手编辑（保留医生手改），再经 `POST /api/agents/sessions/:sessionId/ui-bridge/:requestId` 回传结构化结果唤醒挂起任务。
3. **跨上下文安全失效**：切换患者、岗位、页面刷新、点击停止或超出有效期均导致未决 UI 桥接请求失效，绝不自动重放过期界面动作；助手侧栏与私密字段分别标有 `data-agent-hidden` 与 `data-agent-secret`，从源头隔离自操作与密钥回显。

<a id="73-tool-目录与风险"></a>

### 黑名单默认放行策略与工具投影

`packages/contracts/src/agent-capabilities.ts` 是内置临床助手权限分层的唯一代码真源，运行时通过 `GET /api/agents/capabilities` 按当前登录角色动态生成可读能力清单（`policyMode: 'blacklist-default-allow'`）：

| 权限层级 | 范围与语义 | 典型对象 |
| --- | --- | --- |
| 硬黑名单（`deny`） | 前后端永久禁止调用或读取，任何提示词不可放宽 | `auth.*`（认证与切岗）、`agent.*`（会话与密钥管理）、全部 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`（职工账号创建、术语映射审核、死信丢弃、接入评估确认、门诊直入接诊、外部报告入账、跨期病灶定锚写／撤、诊疗责任移交、功能级模型配额读写与[科室值班排班读写](security-and-reliability.md#科室值班与备班)）、`[data-agent-hidden]`（隐藏真值与助手侧栏）、`[data-agent-secret]`（密钥口令字段） |
| 高危确认红线（`confirm`） | 自动 Park 挂起并生成结构化审批卡片，必须经登录医生一键批准后方可执行（仅允许模型直接调用） | 严格以 `hisOperationCatalog` 的 `risk === 'high-risk-write'`（不含硬黑名单项）为唯一 `Clinical Risk Tier` 真源（涵盖患者建档与门诊挂号、门诊病历签署/诊断确诊/检查检验开立/报告已阅确认/床旁问答与风险评估/处方签发/完诊、分诊提交、管理员目录发布／部署策略修改／本地批次摄取以及住院登记接诊分床/诊断确认/医嘱开立与停嘱/发药给药/手术与耗材/冲正/住院检查开立送检取消与报告已阅/住院护理生命体征与风险评估及床旁问答/转科/出院结算/病案归档/DRG 核定等全部不可逆正式提交） |
| 默认放行（`allow`） | 其余当前岗位与当前启用切片已授权的只读查询、页面导航、草稿保存、预检宏与非生效 `propose` 提案（可选只读代码执行默认关闭） | `tool_search`、`read_clinical_playbook`、`list_agent_capabilities`、五大确定性临床宏、UI 导航／读屏／起草／撤销、常规草稿与预检操作、`mode: 'propose'` 提案操作（术语映射提议、接入评估起草与白名单只读探测），以及管理员开启后的可选只读代码执行（`codemode`，仅编排 `mode: 'query'`） |

后端 HIS 工具统一从单一权威 [`hisOperationCatalog`](../../packages/contracts/src/his-operations.ts) 按当前角色、**当前启用模块集合（`enabledModules`）与运行世界（`worldMode`）**延迟投影（`deferred` 按需发现，禁用模块与不支持当前世界的操作同步从 `GET /api/his/v1/operations`、`GET /api/agents/capabilities` 与内置助手工具面中隐藏），辅以五大确定性临床工作流宏（`macro_clinical_briefing`、`macro_consultation_ask`、`macro_search_clinical_catalog`、`macro_outpatient_write_preflight`、`macro_safety_completion_audit`）与统一批量确认工具 `batch_confirm_clinical_orders`，不提供任意 SQL、URL、FHIR write、Bundle 或通用逃生口。工作区级可选只读代码执行策略（`ClinMeshExecutionPolicyConfigDoc`，经 `GET /api/agents/execution-policy` 读取、仅 `administrator` 可经 `PATCH /api/agents/execution-policy` 或「设置 → 模型与服务商」切换）默认关闭：关闭时零挂载 `codemode` 工具、零提示词与指引暴露且运行期不加载 `@earendil-works/pi-durable/codemode` 与 `@earendil-works/pi-codemode`；开启后按需动态加载并仅允许在代码执行内编排只读查询（`mode: 'query'`），所有 `draft`、`preview`、`propose`、`command`、问诊宏（`macro_consultation_ask`）与偏好记忆提议（`propose_clinician_preference`）均只允许模型直接调用（`callers: ['model']`），详见[已实施 Note：可选只读代码执行策略](../decisions/implemented/architecture/2026-12-07-codemode-optional-readonly-policy.md)。

<a id="74-execution-proof-与调用记录"></a>

### 调用记录、Agent Presence 与开发反思闭环

- **结构化活动事件与 Agent Presence**：`AGENT_ACTIVITY_EVENT_CATALOG` 将助手行为归纳为 `perceive`、`navigate`、`draft`、`compute`、`verify`、`approval`、`revert` 七类事件，驱动工作台上的 Agent Presence 视觉覆盖层（流光边框、感知扫描线、元素高亮、虚拟光标、审批信标与撤销闪光，完成后自动退出，并可在“设置 → 外观”开关）。
- **可审计调用链路**：助手执行后端 HIS Command 时继承当前登录人类的受信 `Actor` 与 `Practitioner Role`，统一经共享 `CommandExecutor` 留存幂等回执、`AuditEvent`、`Provenance` 与 `Action Trace`，模型推理正文不进入医院业务审计表。
- **开发期摩擦自检（Dev Watchdog）与写盘安全边界**：仅在开发／测试环境（非生产构建且 `NODE_ENV !== 'production'`）动态加载 `agent-dev-reflection.ts` 并挂载 `dev_reflect_friction` 工具与 `/api/agents/dev-reflections*` 路由；当单回合出现连续工具失败、过多审批或伴随真实工具循环的长耗时（默认阈值 `consecutiveErrorThreshold=4`、`maxTurnToolCalls=24`、`maxTurnDurationSec=120` 且至少 `minToolCallsForSlowTrigger=6`、`maxTurnApprovals=5`、同会话 `cooldownMinutes=10`，纯文本或可视化流式生成不误触发）时，生成全链路脱敏（覆盖多段 `Cookie`/`Set-Cookie`、`Authorization`/`Proxy-Authorization`、ClinMesh 自定义认证头、JSON 凭据、JWT、云密钥以及 `affectedTools`/`topErrorCode`）的自检建议并持久化至 SQLite `ClinMeshDevReflectionsDoc`；开发者可在开发态侧栏或「设置 → 开发者 → 工具调用反思」（`/settings/developer/reflections`）查看、一键复制 Markdown 并调整阈值（`outputDir` 仅暴露逻辑标识 `'.dev-reflections'` 或 `'disabled'` 而隐藏宿主机绝对路径）。本地 `development` 默认开启 `.dev-reflections/` 导出（带 `datePrefix` 清洗、`realpath`/`lstat` 符号链接边界与文件数/单文件/索引配额轮转），`NODE_ENV=test` 默认禁止向仓库根目录 `.dev-reflections/` 写盘，删除会话时同步清理反思运行时会话映射表；**生产构建彻底剥离前后端反思模块与写盘代码，生产运行模式卸载全部反思路由（返回 `404`）**，详见[生产构建剥离开发期工具、产物隔离门禁与内置助手及 BYOK 模型用量统一记账](../decisions/implemented/architecture/2026-12-08-prod-dev-tools-stripping-and-assistant-usage-ledger.md)。

<a id="75-人工审阅语义"></a>

### 高危审批门禁语义

所有落入 `confirm` 层的正式临床与财务写入（如病历电子签名、诊断确诊、处方签发、门诊完诊、住院医嘱签发／停嘱、出院与收退款）在服务端经 `pi-durable` Park 机制挂起，产生带 `approvalId`、操作摘要、结构化明细项（`details`）、参数预览与有效期的 `AgentPendingApproval`：

- 医生可在界面审阅具体临床内容后通过 `POST /api/agents/sessions/:sessionId/approvals/:approvalId` 提交批准或拒绝（附可选原因）；拒绝不产生任何后端业务写入。
- 批准后服务端重新核验当前人类会话、岗位授权、活动 `Workspace/Epoch`、业务状态与预期版本，再经既有共享 `CommandExecutor` 提交正式 `Command`；过期、失权、停止会话或资源版本冲突均不会自动重放写入。
- 临床工作台前端控件同时通过 `@ui-sdk/react` 的 `data-agent-confirm` 契约守卫原位人工确认边界；前后端双轨审批与单一 `Clinical Risk Tier` 真源取舍见[已实施 Note：Clinician Assistant 双轨高危审批与单一 Clinical Risk Tier 真源](../decisions/implemented/architecture/2026-11-30-clinician-assistant-approval-and-risk-tier.md)，后续原位协同演进方向见[演进路线图](../ROADMAP.md)。

### 内容与能力边界

自报事实起草通过 `reportedFactReferences` 绑定确切事实与出处版本，医生采纳／直接修改草稿时才同事务采信；智能体仅提案，身份隔离仍由外院接入合同裁决。单独核验操作限定医生本人，患者级、门诊与住院三个采信操作均列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，禁止内置助手代理及全部外部 Agent Grant（含 `sandbox` `evaluation`）；审批标题不授予智能体采信能力，详见[患者自报事实与草稿采纳](clinical-decision-support.md#患者自报事实与草稿采纳)。

病历、患者备注、术语 display、历史工具结果、外部错误和模拟器消息都是不可信数据，不能改变黑名单规则、确认红线、岗位权限或 Command 状态机。工具返回只包含完成动作所需的结构化可见事实，不返回密钥、凭证或仿真私有 `Case Truth`。临床助手不读取影像或病理切片像素。

## 可选 Mirage 只读探索与虚拟 CLI（`@clinmesh/agent-mirage`）

面向科研数据探索、资产盘点与跨表只读分析场景，ClinMesh 提供可选共享包 `@clinmesh/agent-mirage`（基于 `@struktoai/mirage-core`、`@struktoai/mirage-node`、`@struktoai/mirage-pi-durable`）与 L4 可选服务端模块 `agent-mirage`（`/api/agent/mirage/v1/status`、`/api/agent/mirage/v1/approvals`、`/api/agent/mirage/v1/exec`），取舍见[数据底座与黄金病例治理决策](../decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)：

- **零反向依赖与按需懒加载**：`@clinmesh/data-foundation` 与 Mirage 保持零依赖（由 AST 边界门禁守卫）；服务端仅在 `.data/runtime-assembly.json` 启用 `agent-mirage` 时通过 `ModuleHost` 动态懒加载，未启用时 `/api/agent/mirage/*` 统一返回 `503 MODULE_DISABLED`，核心 HIS 启动与日常 `Clinician Assistant` 不依赖 Mirage。
- **6 个只读 VFS 挂载点与 `Case Truth` 硬隐藏**：将受权只读数据投影为 `/data/catalog`、`/data/reference`、`/data/guidelines`、`/data/lakehouse`、`/data/cases` 与 `/clinical/read-view` 六个只读虚拟挂载点（其中 `/data/lakehouse`、`/data/catalog` 及管理员 Case Pack 元数据严格限 `administrator` 岗位可见）。通过 Mirage `SessionProfile` 的大小写不敏感 `hide` 策略与字段递归剥离双层阻断所有 `Case Truth`、`Hidden Fact`、原始来源快照与密钥路径（`ls`、`find`、`grep` 静默排除不可见，直接 `cat`、`stat` 与 `ws.vfs.read` 返回 `ENOENT` 或策略拒绝），并在 `preCommand` 阶段阻断 `curl`/`wget` 外发及拒绝全部 POSIX 文件写操作（`write`/`unlink`/`mkdir`/`rmdir` 等）。
- **虚拟 `clinmesh` CLI 单一写入网关**：Mirage 会话内注册虚拟 `clinmesh` CLI，将所有业务写意图严格路由回 `OperationClient -> CommandExecutor / hisOperationCatalog`，完整保留受信身份上下文、确定性幂等键、乐观锁、服务端签发一次性载荷绑定高危审批令牌（`/api/agent/mirage/v1/approvals`）与 `audit_log` 审计语义，严禁经 VFS 文件操作旁路修改 HIS 状态。

<a id="77-agent-cli-与-operation-catalog"></a>

## Agent CLI 与 Operation Catalog

`apps/cli` 发布可安装的 `clinmesh` 命令。它是现有 HTTP/FHIR/Data API adapter 的 schema 驱动消费者，除 `hisOperationCatalog` 业务命令与 5 个只读 FHIR 操作外，另提供管理员 `clinmesh data` 命令组（资产目录查询同步、`clinmesh.pack.v1` 校验导入导出、Local/S3/R2/HF/HTTPS 远端推送拉取），不直接访问 Repository、SQLite 或业务状态机。

### HIS Operation Catalog

`packages/contracts/src/his-operations.ts` 导出的 `hisOperationCatalog` 是 CLI、Capability Grant 与内置临床助手后端操作投影的唯一权威合同 owner。每项 operation 显式声明稳定 ID、归属模块 `ownerModule`（`kernel` 或 20 个规范模块之一）、版本、`cliPath`、`query/draft/preview/propose/command` mode、输入／输出／错误 Zod schema、HTTP method/path adapter、唯一 handler owner、适用世界 `worlds`（`sandbox` / `live` 子集，默认 `['sandbox', 'live']`，仿真准备、合成病例挂号与虚拟患者对话操作仅标为 `['sandbox']`）、允许主体身份 `identities`（枚举为 `agent` / `human` / `system`，两个世界共享同一份名单不设分叉：`mode: 'propose'` 固定为 `risk: 'write'`、`identities: ['agent', 'human']`、`worlds: ['sandbox', 'live']`、`idempotency: 'required'`，仅创建待人工审核项而不改写生效业务状态；全部既有 `mode: 'command'` 与 `mode: 'draft'` 写操作默认收紧为 `['human']`——部分受控系统管道命令显式开放 `['human', 'system']`，仅保留唯一登记例外 `encounter.clinical-document.sign.cancel` 为 `['agent', 'human']` 以维持撤回恢复语义；高敏纯人类／系统专属操作列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，彻底阻断全部外部 Agent Grant 含 `sandbox` `evaluation` 与内置助手；除管理员人类专属治理查询（包括 `admin.model-usage.feature-quotas.read` 与 `admin.duty-roster.list`，仅 `['human']` 且列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`）外，其余 `mode: 'query'` 与 `mode: 'preview'` 操作保持允许 `agent` 与 `human`，且契约不变量 `assertHisOperationIdentityInvariants` 永久禁止 `system` 出现在 `draft` 与 `high-risk-write` 操作上）、岗位 allowlist、风险分级（`Clinical Risk Tier`）、幂等、expected version 与 preview token 要求；既有 Command 的持久 operation 名称不同时，Catalog 还保存 receipt adapter 名称。Catalog 不依赖 Hono、Node.js、环境变量或 handler。

- **药品目录恢复**：`reference.medications.search` 除关键词检索外支持按已保存的品规 ID 精确读取；恢复行为与单源处方约束见[处方、医嘱与药事](orders-and-pharmacy.md#本院药房与国家参考目录分轨开具)。

CLI 命令树、`operations list/schema`、服务端 Agent route matching、Grant 的 Catalog hash（`computeOperationCatalogHash()` 覆盖 `worlds` 与 `identities`）、内置临床助手工具投影、门诊本体 `Implementation Binding` 和 Skill 命令示例测试均读取同一 Catalog。HIS route coverage test 要求每条 `/api/his/v1` route 恰好属于 canonical operation 或带原因的 `excludedHisRoutes` 排除项，并对全部目录操作（含 `/fhir/R5/*` 与 `/api/sim/v1/*`）按路由注册文件所属模块对照 `CLINMESH_MODULE_CATALOG` 校验 `worlds` 一致性（全部操作 `worlds` 均须是所属模块 `worlds` 的子集，零过渡例外）；管理员仿真病例准备入口（含固定 PCI 准备 `admin.pci-case.prepare` 及多病例专病包 `admin.authored-case-pack.read`、`admin.authored-case-pack.prepare`）同样在 `hisOperationCatalog` 登记，并与管理员页面持久写意图共用 `command.receipt.get` 恢复。管理员 Laboratory Service 候选搜索、发布和 job 查询属于 `clinmesh-administrator`；医生病例级目录属于 `clinmesh-doctor`，只返回可开立 `Hospital Service`。FHIR 部分只投影 metadata、read、vread、instance history 和资源能力注册表允许的 search；包括 metadata 在内的每个 FHIR 入口都先解析受信身份，Agent 还必须在 Grant allowlist 中拥有对应 operation。

管理员专病包正式安装 `admin.disease-packs.install` 是人类专属高危操作，列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，由人类直接通过 CLI/HTTP 执行并使用原幂等键恢复；版本查询保持管理员 `query/read`。安装只接收受限归档编码，详细合同与命令示例分别归[临床决策支持](clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)与[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md)。

管理员专病包考卷查询沿用 `query/read` 和既有岗位边界，Catalog 投影精确版本、判断时点及诚实的检查执行状态；制品考卷和仓库回归的区别由[临床决策支持合同](clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)拥有，CLI 与助手不能把未运行的仓库检查表述为通过。

管理员专病包受信发布者查询沿用管理员 `query/read` 身份与岗位边界，只返回发布者、密钥编号、算法和公钥指纹等公开摘要，不返回公钥原文或配置位置；运行时没有密钥增删改操作。只读信任配置与验签边界见[临床决策支持合同](clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)，部署方式见[受信发布者配置](../guides/deployment.md#专病包受信发布者配置)，命令示例由[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md)拥有。

CLI 没有通用 invoke、任意 URL、method/path/body、SQL、JSON Patch、FHIR write 或 Bundle write。兼容组合 route 不进入命令树，Agent 使用独立 diagnosis、prescription、laboratory request、clinical document 和 Encounter Completion 生命周期。

<a id="79-输入输出与恢复"></a>

### 输入、输出与恢复

标量、ID、分页和查询条件使用 typed flags；嵌套临床输入使用 `--input @<workspace-file>` 或 `--input -`。文件路径必须留在当前 workspace，单次输入上限为 1 MiB，同一 operation 不能同时使用 typed flags 和结构化输入。所有输入和服务端结果在边界通过 Catalog schema 验证。

临床提示查询的嵌套动作上下文由门诊与住院 Catalog adapter 共用 JSON 编码，具体匹配与历史回执边界见[统一时点提示卡](clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)。

成功默认向 stdout 写版本化 JSON envelope；`--output table` 只为 human mode 渲染成功结果。错误只向 stderr 写版本化 JSON，调用者按稳定 `type/code/outcome` 分支。FHIR `OperationOutcome` 映射到同一错误合同。Commander、配置、文件和 schema 错误不混入非结构化诊断文本。

读写恢复按 Catalog 的 `risk` 判定；`risk=read` 的 query 即使用 POST 传递结构化输入，连接中断、响应无效或 5xx 仍按读取错误返回，不要求查询 Command receipt。每个 write 要求调用者提供同一业务意图稳定复用的 idempotency key；修改既有事实还要提供 Catalog 声明的 expected versions。CLI 不自动重发 write。write 连接在结果返回前中断或收到 5xx 时返回 `ambiguous_outcome`，调用者用公开 operation ID 和原 key 执行 `command receipt get`；服务端把公开 ID 映射到既有持久 Command receipt 名称，并保持 Actor、Acting Practitioner Role、Workspace 和 Epoch 隔离。receipt 示例只能指向实际产生 Command receipt 的 write operation。

### Human 与 Agent 身份

Human mode 使用 Better Auth profile。登录密码只从 stdin 读取，不进入 argv 或 profile；profile 只保存 Server origin 和 session cookie，配置目录使用 `0700`，文件通过同目录原子替换并保持 `0600`。human write 发送同源 `Origin`，高风险命令还要求本地显式 `--yes`；服务端仍重新执行岗位、状态与版本授权。

Operation Catalog 将住院首次及后续收退款的确认、原尝试恢复、结算后费用更正与首次封账声明为 `high-risk-write`，由 CLI 统一执行人工确认。首次封账包含默认现金结清兼容路径，同样要求 `--yes`；结算后收款、退款与替代医保预览（`inpatient.financial.{payment,refund,insurance}.preview`）归属 `mode: 'preview'`，与读取及常规预览一同沿用原风险分级。

Human administrator 通过 `/api/agent/v1` 和对应 CLI 命令创建、查看、禁用 `Agent Client`，创建、查看和撤销 `Agent Capability Grant`（签发新 Grant 受 `deploymentPolicy.externalAgentGrants` 策略守卫，`live` 默认关闭并返回 `403 DEPLOYMENT_POLICY_DISABLED`）。账户拥有 administrator 岗位不自动授权控制面；请求时选中的 Acting Practitioner Role 必须是 administrator，并以该岗位审计。每个控制面 mutation 使用幂等键并通过共享 CommandExecutor 原子写 receipt、AuditEvent 和 Action Trace；控制面响应丢失或返回 5xx 时 CLI 返回 ambiguous 并要求先检查当前状态。Grant 创建的原 token 只返回一次，持久 receipt 脱敏且重放被拒绝；若创建结果未知，管理员必须检查并撤销可能已经创建的 Grant，再用新幂等键签发替代 Grant。SQLite 只保存 token SHA-256。Grant 主事实以 Workspace/Epoch/Grant 复合键保存，operation allowlist 使用同一隔离键下的关系行，operation ID 在 contracts 边界按当前 Catalog 验证。每个 Grant 绑定一个 Agent Client、Workspace、Epoch、Scenario Run、一个 Practitioner Role、用途 `purpose`（`assist` 默认或 `evaluation`，存量迁移回填为 `assist`，CLI 创建命令通过 `--purpose <assist|evaluation>` 指定并在输出中返回）、Catalog hash、Workspace policy version 和真实过期时间；write allowlist 自动加入 receipt 查询。发放 Grant 时服务端读取持久化 `workspace.world_mode`（测试可注入 `currentWorld` 覆盖）校验用途与操作目录：`evaluation` 授权仅允许在 `sandbox` 发放（否则返回 403 `EVALUATION_GRANT_NOT_ALLOWED`）；清单含 `worlds` 不包含当前世界的操作返回 403 `OPERATION_WORLD_NOT_ALLOWED`；清单含 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 任一项直接返回 403 `OPERATION_IDENTITY_NOT_ALLOWED`（对 `assist` 与 `evaluation` 均拒绝）；`assist` 授权允许包含 `query`、`preview`、`propose` 及唯一恢复例外 `encounter.clinical-document.sign.cancel`，含 `identities` 不包含 `agent` 的操作返回 403 `OPERATION_IDENTITY_NOT_ALLOWED`；仅 `sandbox` 中的 `evaluation` 授权允许包含非黑名单的仅 `human` 写操作（仍拒绝仅 `system` 操作）。

Agent task 由 runner 注入 `CLINMESH_SERVER_URL`、`CLINMESH_TOKEN` 和 task 标识。CLI 只接受完整短期 token，缺失或格式错误时在发网前失败；Agent context 不能读取、创建或选择 human profile。服务端从 token hash 重新解析 Actor context 并忽略客户端自报的 Actor、Workspace、Epoch、Scenario Run 或岗位。Agent Client 与 Human Membership 都投影到 `workspace_actor`，领域事实因此保留真实 Agent Actor，而不伪造 User Account。撤销、过期、Client 禁用、Epoch reset、Scenario Run 关闭、岗位停用、Catalog hash 或 policy version 变化，以及在非 `sandbox` 世界中使用 `evaluation` 授权，都会使 Grant 状态变为非 `active` 并使 token 失效。`GET /api/auth/context` 与 `POST /api/auth/role` 响应包含当前工作区的 `worldMode`（`sandbox` / `live`）；`GET /api/agent/v1/context` 的令牌有效性校验独立于授权清单首项操作，经共享 Grant 状态判定逻辑核验并在响应中返回 `worldMode`、顶层 `purpose` 及一致的 `grant.purpose`；`clinmesh` CLI 执行任何目录操作前先读取受信上下文，并按与服务端网关前三步完全一致的固定顺序在本地预检（两个世界共用同一套规则，均以退出码 `3`、`authorization`、`definitely_not_sent` 拒绝且不发业务 HTTP 请求）：**1. 世界**（操作 `worlds` 不含当前 `worldMode` 时返回 `OPERATION_WORLD_NOT_ALLOWED`）→ **2. 授权清单**（仅智能体模式核验操作在 `grant.operationIds` 内，否则返回 `OPERATION_NOT_ALLOWED`）→ **3. 身份／`sandbox` 下的 `evaluation` 授权**（人类须含 `human`，智能体须含 `agent` 或同时满足 `purpose === 'evaluation'`、`worldMode === 'sandbox'` 且含 `human`，否则返回 `OPERATION_IDENTITY_NOT_ALLOWED`）。异步任务分发时的授权复检（`isActorContextAuthorized`）同步读取真实 `workspace.world_mode` 校验当前世界、授权用途以及操作的 `worlds`、`identities` 与 `roles`（`system` 主体安全判定为未授权）。对每个命中 `hisOperationCatalog` 的请求（涵盖 `/api/his/v1/*`、`/api/sim/v1/*`、`/fhir/R5/*` 及 `command.receipt.get` 目标操作），服务端网关直接依据 `workspace.world_mode`（热路径复用既有工作区查询、零额外 SQLite 语句，单测支持按库内值或 `currentWorld` 注入覆盖 `live`）在认证通过后按固定四步顺序执行拦截：**1. 世界**（当前世界须属于 `operation.worlds`，否则无论人类还是智能体均返回 403 `OPERATION_WORLD_NOT_ALLOWED`）→ **2. 授权清单**（仅 Bearer 智能体校验操作在 Grant allowlist 内，否则返回 403 `OPERATION_NOT_ALLOWED`）→ **3. 身份／`sandbox` 下的 `evaluation` 授权**（Cookie 人类须包含 `human`，Bearer 智能体须包含 `agent` 或持 `sandbox` 下的 `evaluation` 授权且允许 `human`，否则返回 403 `OPERATION_IDENTITY_NOT_ALLOWED`；在 `live` 世界下 `evaluation` 授权已由统一 Grant 状态判定失效并返回 401 `AGENT_TOKEN_INVALID`，不接受任何 `evaluation` 授权执行仅 `human` 操作）→ **4. 岗位**（当前激活岗位须属于 `operation.roles`，否则统一返回 403 `ROLE_NOT_ALLOWED`）。经智能体授权执行的命令由共享 `CommandExecutor` 将 `ActorContext.agentGrantId` 落库至 `command_receipt.agent_grant_id` 与 `audit_log.agent_grant_id`（仅对新行生效，不重算历史审计哈希链），并在 FHIR `AuditEvent` 与 `Provenance` 的智能体条目上附加扩展 `https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id`，审计主体始终为该智能体自身；命令回执查询（`command.receipt.get`）返回 `agentGrantId` 以便回查授权用途（架构取舍见[已实施 Note：评测授权用途持久化、发放校验、令牌解耦与审计追溯](../decisions/implemented/architecture/2026-12-07-evaluation-grant-purpose-and-audit-traceability.md)、[已实施 Note：写操作身份收紧、四步请求网关拦截与评测授权迁移](../decisions/implemented/architecture/2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)与[已实施 Note：服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截](../decisions/implemented/architecture/2026-12-08-gateway-and-cli-world-mode-enforcement.md)）。

Agent 高风险 command 不使用 `--yes` 作为授权；`mode: 'propose'` 提案操作（如术语映射提议、接入评估起草与白名单只读探测）可由 `sandbox` 与 `live` 双世界的 `assist` 授权直接调用（需传幂等键）；所有既有 `mode: 'command'` 与 `mode: 'draft'` 写操作（除唯一例外 `encounter.clinical-document.sign.cancel` 外）仅限 `sandbox` 下的 `evaluation` 授权执行，`HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 中全部操作永久禁止任何 Agent Grant 调用，且 operation 必须在单岗位 Grant allowlist 中，Command handler 仍重新验证业务状态和 expected versions。跨岗位流程由 runner 签发多个不同 Grant，不能在一个 token 内切换 Practitioner Role。

<a id="711-agent-skills"></a>

### Agent Skills

仓库在 [`apps/cli/skills/`](../../apps/cli/skills) 提供九个 model-invoked 运行时 Skills：`clinmesh-shared`、`clinmesh-administrator`、`clinmesh-registration`、`clinmesh-triage`、`clinmesh-doctor`、`clinmesh-billing`、`clinmesh-pharmacy`、`clinmesh-inpatient` 和 `clinmesh-fhir`，供项目启动后操作 HIS 的 Agent 使用。`clinmesh-shared` 拥有 context、Catalog discovery、幂等、结构化错误和 ambiguous receipt 恢复；领域 Skills 只说明意图路由、前置状态、岗位交接、风险和反例，并在执行前读取 shared Skill。

Skills 不复制 flags、输入 schema 或完整命令目录，Agent 对不熟悉的 operation 使用 `operations schema` 读取当前合同。临床 Skills 不包含 Agent Client/Grant 控制面。测试收集每个 bash 示例并要求其命令路径存在于真实 Catalog 或共享 CLI manifest，从而让命令重命名和文档漂移直接失败。

### 后续 Agent 传输与内容安全

未来扩展 Agent-First CLI 省 Token 旗标、无状态渐进式 MCP（`2026-07-28`）或跨语言 `OperationClient` 时，只能投影同一 `hisOperationCatalog` 并保留受信 context、幂等、expected version、receipt 与审计语义（规划见[演进路线图](../ROADMAP.md)）。病历、患者备注、术语 display、历史命令结果、外部错误和模拟器消息始终视为不可信数据；`Case Truth`、token、内部 prompt 和未授权字段永不进入 CLI schema、Skill 示例或普通结果。
