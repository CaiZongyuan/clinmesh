# Agent 接入与能力边界

本文拥有 ClinMesh 内置 `pi-durable` 临床助手（`Clinician Assistant`）、委托会话与提议策略、`@ui-sdk/react` 前端协同桥接、高危人工审批门禁、供应商中立语音交互端口以及 `clinmesh` Agent CLI 的接入与信任边界。系统总入口见[系统架构](../ARCHITECTURE.md)，产品内操作体验与事件清单见[临床助手能力与协作指南](../guides/agent-capabilities.md)，业务验证要求见[测试策略](../TESTING.md)。

<a id="7-agent-适配器与能力边界"></a>

## 外院资料权限

`evidence.document.list`、`evidence.document.review` 与 `evidence.document.archive` 仅限当前责任门诊医生本人使用，均不向助手或委托会话开放。原件检视只在[接诊资料浮窗](examinations-and-reports.md#外院资料原件)提供，原件内容不得进入模型上下文。

## 检查结果闭环查询

`longitudinal-care` 启用时，门诊医生与随访护士可由人类或获授权智能体调用 `longitudinal.closure.list`（可选 `patientId`）和 `longitudinal.closure.read`（必填 `closureId`）。两者均为只读查询，受[当前岗位与闭环主体裁决](security-and-reliability.md#认证授权与审计)约束，未开放签批或放行权限。`longitudinal.closure.review` 仅允许承担当前闭环责任的人类门诊医生执行，禁止授予 Agent。命令见[能力指南](../guides/agent-capabilities.md#检查结果闭环)。

受委托的助手可经 `clinical-changeset.propose` 为 `diagnostic-closure` 提交一个 `longitudinal-action` 组。唯一字段为 `longitudinal.actions`，值含闭环 `revision` 和 `actions`，只接受逐版放行建议。已有草稿时拒绝覆盖。`longitudinal.action.edit`、`longitudinal.action.preview`、`longitudinal.action.apply` 仅供当前负有责任的门诊医生本人使用，所有 Agent Grant 均排除。见[闭环逐版放行与更正追回](examinations-and-reports.md#闭环逐版放行与更正追回)。

## 照护计划查询与提议

启用 `longitudinal-care` 后，门诊医生、随访护士及其获授权智能体可调用 `longitudinal.care-plan.list`（`patientId`）和 `longitudinal.care-plan.read`（`planId`）。查询按计划责任和当前值班窗口裁决。医生列出候选时须同时传入 `subjectKind` 和 `subjectId`，使用 `outpatient` 与病例编号或 `patient` 与患者编号。

受委托助手经 `clinical-changeset.propose` 提议一个 `longitudinal-action` 组，用一次 `set` 设置 `longitudinal.actions`。值含 `patientId` 与非空 `actions`，每项包含 `kind=activate`、`packId`、`packVersion`、`bindingRevision`、`decisionId`、完整 `protocol`、`goals` 和 `reason`，可指定 `attendingRoleId`、`nurseRoleId` 或 `unitPool`。只能选已采用的确切方案，每个决定限选一次。门诊全部采纳可同时处理病历和计划建议。责任医生本人单独预演和签批计划组，助手不能执行 `longitudinal.action.apply`。

## 随访工作项查询与人工处置边界

启用 `longitudinal-care` 后，门诊医生、随访护士及其获授权智能体可调用 `longitudinal.work-item.list`、`longitudinal.work-item.read` 与 `longitudinal.work-item.outreach.list` 只读查询有权访问的随访工作项及外发／原始问答记录（绝不返回明文入口令牌），助手会话经 `LONGITUDINAL_SCOPE_LOOKUP_PORT` 绑定当前患者作用域，跨患者访问返回 `AGENT_SCOPE_CONFLICT`。`longitudinal.work-item.claim`、`longitudinal.work-item.record-contact`、`longitudinal.work-item.escalate` 与 `longitudinal.work-item.resolve` 均限定人类本人执行（`identities: ['human']`），禁止助手代调或随访护士越权签批临床医嘱。命令示例归 `apps/cli/skills/clinmesh-followup/SKILL.md`，详见[随访工作项与交付计时](examinations-and-reports.md#随访工作项与交付计时)。

## 内置临床助手运行时（`pi-durable`）

ClinMesh 在 `apps/server` 内直接运行基于 `@earendil-works/pi-durable` 的持久化双智能体运行时（`clinician-assistant` 与 `patient-agent`），与 Web 医院工作台保持同源，不依赖外部宿主插件或 AG-UI Gateway。

`live` 每次启动在 `Harness.open()` 之前隔离全部已有持久会话及子任务。主库执行中变更和免审批提议先完成自身恢复，随后在读取边界按完整持久化 schema 解析元数据（含临床指令、展示开关、时间与 fork 信息），使用解析结果核查索引、患者／病例／就诊和主体／岗位绑定、变更／所属组／第 ② 档提议的完整复合引用及未决收集意图；通过者重新装载任务后恢复运行，失败者持久隔离。患者代理的索引缺项或错指不能触发自动替换：创建前同时核对既有索引和持久会话记录，事务内禁止覆盖历史索引。引用只来自经 schema 校验的目录请求与成功响应及受信临床上下文，不从模型文字猜编号；fork（含空历史）在创建会话与索引的同一事务内保留继承证据，患者代理共用引用登记。提交与登记之间的崩溃只能按可信原回执补齐，不能重发命令。对象关闭、修订变化或提议已执行不等于缺失，登录过期沿用实时鉴权，不清除或伪造隔离。

会话列表、详情与 SSE 快照的 `session.recovery` 返回 `ready`、`pending` 或 `unrecoverable` 及稳定原因。不可恢复会话的执行入口返回 `409 AGENT_SESSION_UNRECOVERABLE`，待核查入口返回 `409 AGENT_SESSION_RECOVERY_PENDING`；历史按原权限可读，新对话可执行，当前侧栏与全屏聊天只提供新建对话提示；选文追问、画布待办发送及上下文压缩／重置／配置均随只读状态隐藏，已打开的侧问关闭，上下文检查器保留查阅和刷新。历史菜单与全屏历史列表按每条记录的恢复状态隐藏重命名、删除和分支等写入口，关闭已打开的重命名或删除确认；控制器按目标会话编号复核恢复状态。非法展示字段只在只读响应中采用经 schema 校验的安全缺省值，历史搜索使用同一安全摘要匹配并生成片段，原始元数据及隔离判定保持持久。模型、HIS、UI／审批信号、等待、睡眠、后台和子任务均受同一 Storage 门禁，不能用新对话的全局调度绕过。没有完整性证据的旧 live 元数据不能续跑，`sandbox` 保留原恢复行为。文件配对、离线转换和成套恢复合同见[存储与事务](storage.md#database-operations)，取舍见[会话引用核查决策](../decisions/implemented/architecture/2026-12-10-session-clinical-references-and-resume-checks.md)。

<a id="71-surface-与-host-边界"></a>

### 会话作用域、模型路由与语音端口

- **会话绑定与多空间入口**：每个 `Clinician Assistant` 会话在服务端绑定当前受信登录身份的 `workspaceId`、`epoch`、`roleCode` 以及可选 `encounterId`、`caseId`、`patientId`（见 `agentSessionScopeSchema`）。同一持久化会话可在临床工作台右侧抽屉、全屏聊天空间（`/chat`）与个人智能体空间（`/agents`）间无缝续接，支持重命名、分支（`fork`）、手动／自动上下文压缩（`compact`）、交接重置（`reset`）、Markdown 导出、全文搜索、运行中转向／追加（`whenBusy: steer | followUp`）及队列撤回。
- **分入口展示能力开关（`presentationEnabled`）与单向只读边界**：会话通过 `presentationEnabled` 控制是否挂载展示与产物工具：临床工作台抽屉新建会话默认关闭（服务端零挂载展示工具、零可视化提示词开销），`/chat` 与 `/agents` 启动会话默认开启，医生可按会话随时切换。开启后仅向 `Clinician Assistant` 挂载 5 个 `callers: ['model']` 展示工具（`load_ui_guidelines`、`show_widget`、`create_artifact`、`read_artifact`、`update_artifact`），绝不暴露给 `patient-agent`；所有 `Generative Widget` 与 `Assistant Artifact` 仅消费可见 `Clinical Read View`，禁止反向写回 `Staged Draft` 或 HIS `Command`。
- **Artifacts 持久化与隔离浏览器 Runtime**：SQLite `0124_agent-artifacts.sql` 持久化 `agent_artifacts` 与不可变 `agent_artifact_versions`（经 `/api/artifacts/*` 提供按 `Workspace + Epoch + Role + 病例/患者` 或 `Actor + Workspace + Epoch` 隔离的幂等创建、CAS `expectedVersionId` 更新、服务端核验的 Widget 晋升与只增不覆写历史的线性版本恢复；绑定临床病例或患者的产物强制经 `ACCESS_JUDGMENT_PORT` 裁决——列表仅计入并分页当前可读产物，详情／导出／版本校验读权限，新建／更新／恢复校验写权限，越权返回 `403 ROLE_NOT_ALLOWED`）；历史 SSE 快照仅传轻量引用，按需经 `GET /api/agents/sessions/:sessionId/widgets/:callId` 或 `/api/artifacts/:artifactId` 读取正文。生成式 HTML/SVG/图表在独立构建的 `/widget-runtime/index.html` 中运行于 opaque-origin `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`、加载后动态注入零 `'unsafe-eval'` 严格 `<meta>` CSP、单次 nonce 私有 `MessagePort` 白名单桥接、`DOMPurify` + `morphdom` 静默渐进预览、本地 `@ui-sdk/web` 与 `Chart.js` 离线执行、3-frame LRU 池与单文件离线 HTML 导出）；Hono 仅对只读静态资源 `/assets/*` 与 `/widget-runtime/*` 的 `GET`/`HEAD` 响应附加 `Access-Control-Allow-Origin: *`（API 与 FHIR 严格不放宽）。架构取舍见[已实施 Note：对话流式动效底座与轻量 GenUI / Artifacts 架构](../decisions/implemented/architecture/2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts.md)。
- **可选协作画布插件（`collaboration-canvas`，L4 可选插件）**：已从 `agent-runtime` 迁出为独立可物理删除的 L4 可选插件（`apps/server/src/modules/collaboration-canvas/` 与 `apps/web/src/plugins/collaboration-canvas/`，`@open-artifact/*` 为服务端 `optionalDependencies` 并按需动态加载），通过 `@open-artifact/harness-kit@0.18.0` 与内嵌 `@open-artifact/cli@0.18.0` 提供 9 类富编辑器产物（Slides、Sheets、Docs、Data、Whiteboard、Design、Design System、Motion、Page）与多格式导出。各预设默认关闭（禁用时 `/api/open-artifact/*` 返回 `503 MODULE_DISABLED`，未安装插件目录时尝试启用返回 `PLUGIN_NOT_INSTALLED`，零进程与零提示词开销），需在部署策略允许 `plugin-write-business-db` 后启用插件，并在「设置 → 开发者 → 协作画布」（`/settings/developer/canvas`）或 `/agents` 开启工作区开关（导出同时受 `local-file-export` 策略约束）；开启后仅向 `presentationEnabled === true` 的临床助手个人会话挂载 `Artifact`、`ArtifactData`、`ArtifactComments` 及严格路径监禁的 `oa_list_files` / `oa_read_file` / `oa_write_file`（仅限 daemon 产物 `<root>` 与只读类型指南，严禁访问 ClinMesh 源码、SQLite 或密钥；永久零暴露给 `patient-agent`）。服务端代理 `/api/open-artifact/*` 与 `/api/open-artifact/events`（daemon bearer token 永不下发浏览器），前端 `OpenArtifactFrame` 按动态 `embedOrigins` 白名单嵌入 Shell 并支持页面批注双向唤醒（`delivered` / `resumed` / `drafted`）。该外部本机守护进程产物独立于 ClinMesh SQLite 与 Epoch 隔离域，严禁写入真实患者隐私或密钥；架构取舍见[可选 Open Artifact Harness 集成](../decisions/implemented/architecture/2026-11-30-open-artifact-harness-integration.md)与[可选插件迁出与预设默认状态统一](../decisions/implemented/architecture/2026-12-08-optional-plugins-extraction-and-preset-defaults.md)。
- **独立副聊与上下文可观测性**：支持不污染主会话历史的独立侧边问答（`side-question`）、`@` 临床实体上下文引用（体征、问诊、检验、影像、功能检查、病理、用药）以及可由医生审批／丢弃的个人工作偏好记忆（`/api/agents/memory`）；`POST /api/agents/sessions` 与 `POST /api/agents/side-question` 在绑定临床主体时须先通过 `ACCESS_JUDGMENT_PORT` 读权限裁决（无权返回 `403 ROLE_NOT_ALLOWED` 且不落库不返回映射），启用委托会话校验时可见临床只读工具在缺少 `delegatedSessionId` 时失败关闭返回 `401 AGENT_AUTH_CONTEXT_EXPIRED`；内置 **Context Inspector**（`/api/agents/sessions/:sessionId/context` 与 `/model-calls/:callId`）按项展示每次模型调用的真实 Token 占比、排除上下文、TTFT 与耗时。`/chat` 的「预问诊」只读分类复用 Context Inspector 回放正式及未回收试诊会话的调用快照（自动剥离隐藏推理标签、零密钥与零原图，未采集指标显式标注，隐藏全部写与重置控件），严格按角色、工作区、世代与责任医生隔离，试诊回收后返回 404，监控写入异常不阻断患者提交。
- **多模型源、服务端加密凭据、部署策略与统一用量记账**：支持配置服务端默认或个人加密凭据提供的 `openai-compatible`、`anthropic`、`gemini` 与合成 `mock` Provider；个人模型与语音 API Key 经 `/api/settings/v1/credentials/*` 加密存于服务端 `.data/server-credentials.enc.json`（浏览器零密钥存储），预问诊的 `intake`、`vision`、`stt`、`tts` 四类服务支持在设置页独立配置 `inherit` 或 `custom` 并经服务端 SSRF 校验与脱敏持久化，所有院外模型调用、BYOK 密钥、云语音／浏览器语音及宿主机本地 CLI 发现（默认关闭 `CLINMESH_LOCAL_CLI_PROVIDERS=false`）统一受 8 项 `deploymentPolicy` 守卫（关闭时返回 `403 DEPLOYMENT_POLICY_DISABLED`；关闭 `external-llm` 时仍放行 `CLINMESH_ON_PREM_LLM_ENDPOINTS` 登记的院内端点）；内置助手主对话、多步工具循环、压缩、侧边追问、连通性测试及 BYOK 调用统一接入 `ModelUsageService` 账本并受双层 `ModelUsageControl` 配额约束（原始 API Key 永不回传浏览器、永不落库或写入审计与日志）。
- **供应商中立语音与分层护栏**：可选 `voice` 插件通过 `SttProviderPort`、`SttSession` 与 `TtsProviderPort` 提供职工配置 HTTP、识别 WS 和 WAV 合成 HTTP；模块端口、可选装配类型与浏览器仅消费 `server` / `web-speech` / `unavailable`、分别可用的识别与合成能力、通用音色及支持选项。当前云适配器封装 Paraformer realtime v2 16 kHz、Sambert 协议、十种音色映射及按患者性别年龄选声；院内适配器消费登记的 speech 端点，分别支持 FunASR 2pass 的在线增量与离线修订、CosyVoice SFT 的表单与 PCM 转 WAV，通用消费者无需供应商分支。院内端点和认证只来自服务端配置，实际 DNS 地址受守卫且不跟随重定向；部署版本与音色范围见[院内语音配置](../guides/deployment.md#院内语音funasr-2pass-与-cosyvoice)。服务端环境变量和加密个人凭据继续生效，live 拒绝请求或个人凭据中的 workspace，凭据不回传浏览器。配置未知、读取失败或插件关闭均不启动浏览器回退，云端和浏览器出口继续受部署策略保护，院内能力不受云总开关误挡，live 插件默认关闭。Cookie、可信来源、单帧与会话上限、音频和控制帧限流、TTS 并发与租约幂等释放合同不变。
- **句段与人工口述边界**：识别回调及 wire 的临时文本、最终提交均携带稳定会话内标识、原文本、上游 `finalized` 与 `timing`。已知时间只接受本音频会话内合法相对整数毫秒；缺失或非法时间标为 `unknown`，不携带起止值。连续模式逐句提交，按住口述只向人工输入提交一次合并文本，逐句状态保持独立。停止、结束超时、上游断连及浏览器本地停止兜底保留已收到的未定稿尾句；这些文本可进入医生本人的问诊输入和助手草稿，但未定稿或时间未知的原句段均不具备环境听写事实或查体出处资格，人工编辑不能提升原出处资格。显式取消、切患者及卸载丢弃未提交输入；传输中断不恢复从未送达的文本，不保存音频。协议取舍见[语音端口与句段出处决策](../decisions/implemented/architecture/2026-12-10-neutral-voice-ports-and-segment-provenance.md)。

<a id="72-page-context"></a>

### 本次就诊的助手代问

沙盘中的责任医生在诊室问诊浮窗开启或收回“允许助手直接提问”。仅在诊且绑定有效 AI 患者时可开启。职工会话通过 `GET /api/agents/consultation/:encounterId/grant` 读取状态，通过同路径的 `POST` 提交带幂等键的显式命令。服务端校验来源与医生身份，复用 `Agent Capability Grant` 记录工作区、运行、就诊、医生和执业岗位，限定 `encounter.consultation.ask`。内置授权不签发外部令牌。完诊、退号、真人模式和 live 世界均不可用。

临床助手配置对话工具时按委托会话检查授权，仅向已授权的助手提供 `ask_patient`。模型只提交问题文本，服务端绑定就诊和版本，执行和患者回答写入前复核授权。收回后保留已提交的问题，再次授权产生新编号，旧回答不能写入。授权变更和代问均由 Command 审计，代问的问答轮次以 `assistantGrantId` 关联 `audit_log.agent_grant_id`，委托医生由 `delegating_actor_id` 标识。

代问与医生输入共用诊中问答、模型额度、超时、就诊事实和[后台整理](#后台整理ambient-trigger)。患者代理保留独立工具集，只接收人设、亲历和已告知的对话。右栏展示工具返回的原问原答，浮窗按来源标注助手代问。

### 后台整理（Ambient Trigger）

`agent-runtime` 内的 `AmbientTriggerService`（[`ambient-trigger-service.ts`](../../apps/server/src/modules/agent-runtime/application/ambient-trigger-service.ts)）在门诊接诊期间异步整理可见临床事实并向待签批草稿层提交病历起草建议，不修改正式病历正文或已签文书：

- **触发源**：共 8 类 `AmbientTriggerKind`——`encounter-start`（开始接诊）、`consultation-answer`（医患问诊）、`diagnosis-revised`（诊断修订）由 `outpatient.onClinicalEvent` 触发；`external-document`（外院资料变动）由 `clinical-evidence.onExternalDocumentChanged` 在 `adopted` 或 `replaced` 时触发；`report-published`（本院报告回传）与 `reports-viewed`（本院报告已查看）由 `kernel.inTransactionHooks` 订阅 `diagnostics` 钩子经 `queueMicrotask` 异步调度；`ambient-scribe`（诊间听写定稿保存，或已定稿句段的说话人标注变化并静默 1.5 秒，连续标注合并为一次）在 `voice` 启用时经 `attachAmbientVoiceReader` 触发；`manual-retry` 由医生调用 `POST /api/his/v1/doctor/cases/:caseId/ambient-trigger/retry` 触发（强制执行，绕过暂停态；可带 `turnId` 只补跑一轮失败的问答及依赖它的更正轮次）。另支持 `POST /api/his/v1/doctor/cases/:caseId/ambient-trigger/pause` 暂停或恢复：暂停态与暂停期间到达的触发持久化于 `ambient_case_state`，服务重启后保留；被暂停打断的整理按暂停期间到达的事件登记，恢复后补跑，空暂停不补跑。
- **输入与红线**：先校验门诊病例仍为 `in-progress`（已完诊直接结束），采集并读取 `VISIT_FACTS_PORT` 现行 `visitFacts`（记录 `inputFactVersion`），汇集待签批变更当前字段值、本院已发布报告、已采信且未过期／未失效的外院事实、已定稿普通诊间听写、时间已知且 `endMs > startMs` 的口述查体专道定稿与已确认诊断，并异步刷新临床提示查询。模型回合经 `pi-durable` 独立通道执行（`ambientModelOutputSchema` 严格 JSON Schema、最多纠正重试一次并计入模型用量账本）。听写每批 20 条、外院事实每批 12 条，最多 3 批，每批独立计时；后续批次以当前病历加前批已接受内容为底稿续写同一字段并合并来源，未完整保留前批原文的结果不覆盖，记为 `batch-not-merged` 并写入 `coverage`；超出批次上限时以来源有效的待审后台草稿为首批底稿，批次未完成时不覆盖内容更全的待审草稿；后续批次超时或输出无效时保留已完成批次的草稿并记为可重试的 `partial-applied`，未覆盖范围写入 `coverage`。能确认抑制推理的模型（gpt-5、o 系列、Gemini 2.5、GLM 4.5 及以上）使用收紧预算：事实抽取总时限 35 秒、单次 20 秒、输出 1024 token，起草总时限 40 秒、单次 25 秒、输出 1536 token；其余模型沿用部署的 AI 超时且不设输出上限。端点以 HTTP 400 拒绝预算参数时，去掉推理参数、输出上限与单次时限重试。每条提案的 `sourceQuote` 必须在对应唯一来源中逐字命中（多出处须匹配 `sourceReference`，诊前过敏史仅限 `allergy.*` 命名空间），否则丢弃；`physicalExamination` 严禁从患者口述或普通听写推断，仅接受 `ambient-exam` 逐字引用口述查体专道定稿并绑定 `ambientSource`，已标为患者或其他人的句段排除，未标说话人的实时口述可用；`menstrualHistory` 与 `obstetricHistory` 仅接受患者本人关于自己的原话，医生提问、报告、外院资料、亲属事实、提及亲友月经生育情况的听写与未标说话人的听写均不作依据；主诉、现病史、既往史、家族史与过敏史不以标为医生的听写为依据，除家族史外也不采信亲属事实，过敏史另排除先提及亲友的听写，违反时记为 `source-not-patient`。听写来源的 `versionId` 随说话人标注变化（未标与患者同版），改标后据此起草的待审草稿标为过期，口述查体句段改标为非医生时同样过期。
- **产出与来源冻结**：以内置助手委托身份（`BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID`、`actorKind: 'agent'`、`delegatingActorId` 为责任医生）调用 `clinical-proposal.propose`（幂等键 `ambient-trigger:<runId>:rev<expectedRev>`，`turnId: ambient-trigger:<runId>`），写入 `clinical-note` 组的待确认 `agentDrafts`。待签批变更处于签批预演状态（`lastPreviewRev === rev` 且已有预演时间 `lastPreviewAt`），或非手动重试且存在含医生内容的非 `clinical-note` 待签草稿组时暂缓写入（只含助手建议、医生未改动的草稿组不算医生正在编辑；遇 `CHANGESET_REV_CONFLICT` 刷新重判一次）。医生采纳或基于建议修改时记录 `fieldOrigins`（`sourceKind`、`adoptionMode`、`draftId`、`sourceReferences`、`turnId`），正式签署时冻结写入该版已签文书的不可覆盖 `originSnapshot`；相关入口与来源回放见[门诊病历起草与签署来源](../decisions/implemented/architecture/2026-12-18-outpatient-note-origins.md)、[隔离诊前助手与诊中病历补充](../decisions/implemented/architecture/2026-12-14-consultation-drafts.md)与[后台整理按医生内容暂缓与问诊事实引用前置校验](../decisions/implemented/bug-fix/2026-12-21-ambient-defer-and-fact-id-validation.md)。
- **运行记录与失败处理**：运行状态持久化于 `agent-runtime` 拥有的 `ambient_trigger_run` 表（`scope_key = workspaceId::epoch::caseId`，单病例保留读取最近 40 条），状态含 `running`、`completed`、`needs-review`、`failed`、`superseded`、`deferred`。问诊事实按轮次记录于 `ambient_fact_turn_state`，同一失败轮次自动尝试 2 次后等待手动重试，不阻塞后续独立轮次。同病例新事件在事实提取期间合并进当前运行，逐个收集直到没有新事件再起草；在起草期间到达则中止旧草稿并标为 `superseded`，由后继运行承担其触发意图。合并不丢弃手动重试意图，也不因单轮问诊失败阻塞报告、外院资料等独立依据；本轮提取全部失败但仍有已提取未起草的事实时继续起草并披露缺口。版本／修订竞态标为 `superseded` 且不可重试；服务停止或重启恢复（`recoverInterrupted`）将遗留 `running` 标为 `failed`（`canRetry: true`）；模型不可用（`MODEL_UNAVAILABLE`）、输出不合规（`AMBIENT_OUTPUT_INVALID`）与上游异常均记录 `failed` 与 `errorMessage`（`canRetry: true`），不阻断医生手动书写、开单与完诊。只读「诊疗回顾」接口 `GET /api/his/v1/doctor/cases/:caseId/encounter-review` 汇总展示时间线、字段变更来源、后台整理与助手对话合并工作记录及门诊诊疗建议历史（`adviceRuns` / `adviceHistory`，建议生成合同见[门诊建议按就诊事实版本生成](../decisions/implemented/architecture/2026-12-18-outpatient-advice.md)与[门诊右栏诊疗建议](../DESIGN.md#门诊右栏诊疗建议)）。
- **与医生手写及对话稿的冲突规则**：后台整理只写 `agentDrafts` 而不覆盖医生正文；医生编辑、删除或清空均锁定对应字段。同字段同提出者的对话稿与后台整理稿分开保存，二者并存时优先展示与计入对话稿，采纳或按条忽略任一稿时一并清除另一稿（`ambientSource` 查体原句单独处理）。详细锁保护与批量采纳判定由[待签批变更与工作面](clinical-workflows.md#待签批变更与工作面)唯一拥有，取舍见[门诊病历按来源保留对话改写](../decisions/implemented/bug-fix/2026-12-19-record-draft-priority.md)，知情听写与口述查体专道规则见[门诊知情听写与医生口述](outpatient-workflows.md#门诊知情听写与医生口述)。

### SSE 与 Park + Signal UI 桥接

浏览器与服务端 `pi-durable` 任务之间通过同源 SSE（`GET /api/agents/sessions/:sessionId/events`）加受 CSRF 保护的 POST 端点协同，不维护额外的 UI 专用长连接 WebSocket 状态机；建连仅校验访问权限后下发首包权威 `snapshot`（`seq: 1`，消除双次全量投影），`GET` 与 `watch` 统一采用最新 500 条 transcript entry 窗口口径，40ms 高频流式输出期间通过 `live-delta` 仅推送活跃流式消息与受影响工具块、通过同步 `harness.observeCommits()` 零读盘推送自定义 `ClinMesh*Doc`（审批、`mutationVersion`、UI Bridge、Open Artifact 唤醒与开发反思）的 `status-patch`，并在轮次结束、压缩、分叉、重置或模型调用快照落库时下发权威 `snapshot` 校准；前端消费者遇到 `seq` 断层、帧解析失败或重连时自动回退 `GET /api/agents/sessions/:sessionId` 对齐（架构取舍见[已实施 Note：Agent SSE 增量投影、语音限流护栏与开发反思边界](../decisions/implemented/architecture/2026-12-01-agent-sse-voice-guardrails-and-dev-reflection-boundaries.md)）：

1. **瞬时 UI 交互挂起（`Volatile Interaction`）**：当助手调用前端协同工具（`ui_read_workspace`、`ui_navigate_workspace`、`ui_stage_form_draft`、`ui_act_workspace`、`ui_undo_agent_edits`）时，服务端在会话状态中写入带唯一 `requestId` 与有效期的 `AgentUiBridgeRequest`（支持 `scopedSnapshot`、`navigate`、`query`、`stage`、`act`、`undoAgent` 六类动作），将当前工具调用挂起并通过 `harness.observeCommits()` 推送 SSE `status-patch`（建连或结构变化时包含在权威 `snapshot` 中）。
2. **浏览器本地执行与回传**：`apps/web/src/shell/ui-agent-bridge.ts` 经 `@ui-sdk/react` 在当前工作台执行作用域内读取、页签切换、表单草稿暂存（`Staged Draft`）或仅撤销助手编辑（保留医生手改），再经 `POST /api/agents/sessions/:sessionId/ui-bridge/:requestId` 回传结构化结果唤醒挂起任务。
3. **跨上下文安全失效**：切换患者、岗位、页面刷新、点击停止或超出有效期均导致未决 UI 桥接请求失效，绝不自动重放过期界面动作；助手侧栏与私密字段分别标有 `data-agent-hidden` 与 `data-agent-secret`，从源头隔离自操作与密钥回显。

<a id="73-tool-目录与风险"></a>

### 黑名单默认放行策略与工具投影

`agent-capabilities.ts` 与操作目录共同裁定内置助手的可见工具。`policyMode` 保留既有 wire 值；实际工具投影仅允许非黑名单、允许 `agent` 身份的查询、只读预检与 `propose`。命令、医生草稿直接写入及会写预览记录的预检不投影，执行入口也按同一规则拒绝。只读工作流宏、资料与目录检索、页面辅助、偏好建议及可选展示能力保留；旧问诊追问宏与临床批量确认执行器已拆除。

内置助手以 `actor-clinician-assistant` 委托会话执行业务调用，岗位在对话创建时锁定。每次经网关核验医生会话是否仍有效及委托岗位是否启用；其他页面切岗不改变已有对话。业务请求不带医生 Cookie 或 Authorization，也不在内存中保留这些凭据。纯人类治理、隐藏内容、私密字段与部署策略仍独立生效。命令与审计记录的主体、委托人和会话留痕由共享内核负责。

仅医生本人可用 `clinical-changeset.edit` 修改采纳。独立手写省略 `adoptedFromDraftId`。替换、追加或直接修改预填时，在对应的 `set` 或 `upsert-row` 内指定该标识。收到 `CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED` 后重新读取，医生核对更新资料后才可用新幂等键在该操作传 `confirmStale: true`。助手不得代为确认。详见[待签批变更与工作面](clinical-workflows.md#待签批变更与工作面)。

临床建议通过 `clinical-changeset.propose` 进入智能体草稿层，不改医生内容或正式记录；临床采纳与签批仅在中栏处理。第 ② 档操作经操作提议入口按配置审批，右栏不重复审批。工作区可选 `codemode` 仍默认关闭，仅管理员开启后编排只读查询；提议、预检、偏好建议与页面操作不能在代码执行中绕过边界。

住院医生场景下，内置助手提供只读工作流宏 `macro_inpatient_briefing` 及 `inpatient.ward-monitoring.read` / `inpatient.monitoring.read` 紧凑投影（零 `Case Truth` 泄漏）；前端住院工作台通过共享 `<AdvicePortal>` 在右栏呈现确定性床旁安全红线（窦缓慎用 β 阻滞剂、低氧、少尿／容量正平衡、CKD 3b+、高钾）与全病区查房优先级排序，SBAR 查房回应建议经二次核对面板并标注 `agentResponsibility` / `data-agent-confirm` 由医生本人确认后写入 `inpatient.daily-care.record`（零 AI 静默直写），趋势图与红线中的「AI 归因」经客户端桥接切换至右栏只读对话而不影响门诊医生站与首屏构建体积。

<a id="74-execution-proof-与调用记录"></a>

### 调用记录、Agent Presence 与开发反思闭环

临床右栏只常驻对话、资料引用、听写、发送／停止，顶部保留新建、历史、更多与收起；起草后只显示可定位中栏的一行回执。模型与推理选择归设置，开发反思与按需会话上下文检查归开发者工具；高级对话、侧边追问、版本化产物与效果组件底层代码保留。临床工作台只轻高亮辅助操作的目标，不挂载全屏流光或虚拟光标，也不显示逐条回复的模型与耗时。

开发反思仍仅在开发／测试环境加载，继续遵守全链路脱敏、落盘配额与生产构建剥离合同；设置中的开发者工具可查阅会话上下文，关闭折叠区域时不发起会话读取。反思条目不再建议恢复临床批量确认工具。模型用量与审计规则不变，详见[生产构建与用量记账决策](../decisions/implemented/architecture/2026-12-08-prod-dev-tools-stripping-and-assistant-usage-ledger.md)。

<a id="75-人工审阅语义"></a>

### 高危审批门禁语义

内置助手不通过审批卡执行临床写入。审批组件和持久化 Park／Signal 机制保留给非临床场景，工作偏好建议可等待本人批准或拒绝，重启后仍通过原信号处理。同内容的待审偏好在不同会话中各自持有独立记忆与审批卡，拒绝或过期只终止对应提案；再次提议已批准的同内容偏好时复用生效记忆，不再创建审批卡。审批标识采用封闭清单，历史临床审批不展示，处理接口返回 `AGENT_APPROVAL_NOT_FOUND`。该确认不授予任何目录命令权限，也不能绕过部署策略。

页面责任控件使用设计系统的 `agentResponsibility`／`data-agent-responsibility`；提交按钮、已有 `data-agent-confirm` 及破坏性按钮自动带责任标记，业务控件可显式声明。桥接层检查真实目标及祖先，覆盖点击、press、键盘提交、导航回退与 WebMCP。责任动作始终拒绝，只高亮说明，确认策略或右栏审批均不能放行。检查单条取消／重试与多选后的批量核对和执行同样由人操作；进入“更多”、多选、搜索与页面定位仍属辅助动作。标记表达页面人工责任，操作目录的 `risk` 仍是唯一业务风险分级。直接调用与 WebMCP 共用 SDK `allow` 回调提供的真实目标集合，按 SDK 已完成的子按钮、页签及等价标签解析结果检查；目标集合为空时拒绝执行。只读原因展开与目录重读不标为责任动作，删除服务端草稿及复查、跟进等业务处置仍须由人执行。

未接入单轨工作面的表单代填仅在浏览器内暂存并支持撤销，不保存业务；已接入单轨的临床表单只能通过提议起草。桥接按真实字段的编辑语义拒绝值修改及等价激活，不依赖 `setValue` 等动作名称的白名单；医嘱时效等临床选择字段显式声明责任边界，页签、搜索及标有 `data-agent-search` 的辅助筛选继续可用。除附出处引用已记录的客观测量原值外，助手只能通过 `clinical-changeset.propose` 携带 `ambientSource` 逐字引用[同诊次口述查体专道定稿](outpatient-workflows.md#门诊知情听写与医生口述)提出查体建议，不得通过表单代填或从普通听写推断查体发现。源码门禁覆盖右栏文案与常见责任控件漏标，包括共享草稿组件的采纳、替换、追加、丢弃和撤销回调；建议展开与查询重读保持可用。真实组件测试覆盖动态文案和等价激活路径。取舍见[助手提议与页面责任决策](../decisions/implemented/architecture/2026-12-10-assistant-proposals-and-human-page-responsibility.md)。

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

`clinmesh operations schema workspace.events` 展示的是 NDJSON 单帧合同，不是一次性 JSON 响应。`GET /api/his/v1/workspace/events` 仅供职工浏览器携带登录会话与 `X-ClinMesh-Practitioner-Role` 订阅；目录可发现不代表 Agent 可调用。失效帧只含查询族、主体编号和修订号，控制游标仅供 `Last-Event-ID` 续传；收到 `gap` 按当前授权重查。

`personal-item.list` 是仅限职工身份的只读查询，不向 Agent Grant 开放。服务端按当前执业岗位和责任筛选本人事项，不接受指定患者或受理人。传入 `key` 时重新核对处理权限和来源状态；已处理、已转交或下游状态序号已变化的事项返回 404。事项键不授予患者访问权或签批权。

[下游退回重签](orders-and-pharmacy.md#下游退回与新组重签)的替代关系只能由医生本人通过 `clinical-changeset.edit` 在创建新组时指定。助手不得代建关联、覆盖冲突草稿或代做外部对账；来源失效时由医生刷新核实。

`clinmesh identity patient-channel entry issue` 只允许经授权的人类职工执行。`identity.patient-channel.entry.issue` 不可授予任何 Agent Grant（包括 sandbox evaluation），也不投影为助手工具。一次性令牌只在首次成功响应中返回，幂等重放与持久回执都不能恢复明文，详见[患者通道认证](security-and-reliability.md#患者通道认证)。

`outpatient.previsit.read`（`clinmesh doctor case previsit get --case-id <case-id>`）是仅限 `outpatient-doctor` 岗位的只读查询，允许人类门诊医生、受委托的内置临床助手及获授权智能体在接诊后按照当前病例照护权限读取冻结交接包、已绑定的诊前小结、填写人、逐轮原话出处、优先风险与待补问；接诊前返回 `WORKFLOW_CONFLICT`，越权读取返回权限拒绝。诊前登记的本院自报事实在医生采信或采纳草稿前保持待采信状态，不得直接进入评分或红线规则，详见[诊前补充病史](outpatient-workflows.md#诊前补充病史)。

`apps/cli` 发布可安装的 `clinmesh` 命令。它是现有 HTTP/FHIR/Data API adapter 的 schema 驱动消费者，除 `hisOperationCatalog` 业务命令与 5 个只读 FHIR 操作外，另提供管理员 `clinmesh data` 命令组（资产目录查询同步、`clinmesh.pack.v1` 校验导入导出、Local/S3/R2/HF/HTTPS 远端推送拉取），不直接访问 Repository、SQLite 或业务状态机。

### HIS Operation Catalog

`packages/contracts/src/his-operations.ts` 导出的 `hisOperationCatalog` 是 CLI、Capability Grant 与内置临床助手后端操作投影的唯一权威合同 owner。每项 operation 显式声明稳定 ID、归属模块 `ownerModule`（`kernel` 或 [`CONTRACT_MODULE_IDS`](../../packages/contracts/src/module-ids.ts) 中的模块）、版本、`cliPath`、`query/draft/preview/propose/command` mode、输入／输出／错误 Zod schema、HTTP method/path adapter、唯一 handler owner、适用世界 `worlds`（`sandbox` / `live` 子集，默认 `['sandbox', 'live']`，仿真准备、合成病例挂号与虚拟患者对话操作仅标为 `['sandbox']`）、允许主体身份 `identities`（枚举为 `agent` / `human` / `system`，两个世界共享同一份名单不设分叉：`mode: 'propose'` 固定为 `risk: 'write'`、`identities: ['agent', 'human']`、`worlds: ['sandbox', 'live']`、`idempotency: 'required'`，仅创建待人工审核项而不改写生效业务状态；全部既有 `mode: 'command'` 与 `mode: 'draft'` 写操作默认收紧为 `['human']`——部分受控系统管道命令显式开放 `['human', 'system']`，仅保留唯一登记例外 `encounter.clinical-document.sign.cancel` 为 `['agent', 'human']` 以维持撤回恢复语义；高敏纯人类／系统专属操作列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，彻底阻断全部外部 Agent Grant 含 `sandbox` `evaluation` 与内置助手；除管理员人类专属治理查询（包括 `admin.model-usage.feature-quotas.read` 与 `admin.duty-roster.list`，仅 `['human']` 且列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`）外，其余 `mode: 'query'` 与 `mode: 'preview'` 操作保持允许 `agent` 与 `human`，且契约不变量 `assertHisOperationIdentityInvariants` 永久禁止 `system` 出现在 `draft` 与 `high-risk-write` 操作上）、岗位 allowlist、风险分级（`Clinical Risk Tier`）、幂等、expected version 与 preview token 要求；既有 Command 的持久 operation 名称不同时，Catalog 还保存 receipt adapter 名称。Catalog 不依赖 Hono、Node.js、环境变量或 handler。

- **药品目录恢复**：`reference.medications.search` 除关键词检索外支持按已保存的品规 ID 精确读取；恢复行为与混源自动拆方及多张处方规则见[处方、医嘱与药事](orders-and-pharmacy.md#本院药房与国家参考目录分轨开具)。

CLI 命令树、`operations list/schema`、服务端 Agent route matching、Grant 的 Catalog hash（`computeOperationCatalogHash()` 覆盖 `worlds` 与 `identities`）、内置临床助手工具投影、门诊本体 `Implementation Binding` 和 Skill 命令示例测试均读取同一 Catalog。HIS route coverage test 要求每条 `/api/his/v1` route 恰好属于 canonical operation 或带原因的 `excludedHisRoutes` 排除项，并对全部目录操作（含 `/fhir/R5/*` 与 `/api/sim/v1/*`）按路由注册文件所属模块对照 `CLINMESH_MODULE_CATALOG` 校验 `worlds` 一致性（全部操作 `worlds` 均须是所属模块 `worlds` 的子集，零过渡例外）；管理员仿真病例准备入口（含固定 PCI 准备 `admin.pci-case.prepare` 及多病例专病包 `admin.authored-case-pack.read`、`admin.authored-case-pack.prepare`）同样在 `hisOperationCatalog` 登记，并与管理员页面持久写意图共用 `command.receipt.get` 恢复。管理员 Laboratory Service 候选搜索、发布和 job 查询属于 `clinmesh-administrator`；医生病例级目录属于 `clinmesh-doctor`，只返回可开立 `Hospital Service`。FHIR 部分只投影 metadata、read、vread、instance history 和资源能力注册表允许的 search；包括 metadata 在内的每个 FHIR 入口都先解析受信身份，Agent 还必须在 Grant allowlist 中拥有对应 operation。

管理员专病包正式安装 `admin.disease-packs.install` 与开发目录显式重载 `admin.disease-packs.dev-reload` 是人类专属高危操作，列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，由人类直接通过 CLI/HTTP 执行并使用原幂等键恢复；版本查询保持管理员 `query/read`。正式安装只接收受限归档编码，开发重载只接收服务端登记目录键且仅在 sandbox 开发进程提供，生产／live 运行发现面隐藏该操作。详细合同与命令示例分别归[临床决策支持](clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)与[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md)。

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

患者长期专病入组查询允许有患者读取权限的医生及获授权智能体，退出影响查询另核验患者与全部计划责任；确认、重新入组及退出仅限人类责任医生本人，内置助手与外部 Agent Grant 均不能代签或代点。共享目录驱动 `doctor patient disease-pack-binding` CLI 分组与 `--yes` 高危确认，恢复使用原医生岗位和原幂等键，完整合同见[患者长期入组](clinical-decision-support.md#患者长期入组与主体绑定)。

指定主体的专病采用查询按主体读取权裁决。采用、停用及两类病例 toggle 均限制为人类医生，助手不能通过工具或界面代点责任控件。

Human mode 使用 Better Auth profile。登录密码只从 stdin 读取，不进入 argv 或 profile；profile 只保存 Server origin 和 session cookie，配置目录使用 `0700`，文件通过同目录原子替换并保持 `0600`。human write 发送同源 `Origin`，高风险命令还要求本地显式 `--yes`；服务端仍重新执行岗位、状态与版本授权。

Operation Catalog 将住院首次及后续收退款的确认、原尝试恢复、结算后费用更正与首次封账声明为 `high-risk-write`，由 CLI 统一执行人工确认。首次封账包含默认现金结清兼容路径，同样要求 `--yes`；结算后收款、退款与替代医保预览（`inpatient.financial.{payment,refund,insurance}.preview`）归属 `mode: 'preview'`，与读取及常规预览一同沿用原风险分级。

Human administrator 通过 `/api/agent/v1` 和对应 CLI 命令创建、查看、禁用 `Agent Client`，创建、查看和撤销 `Agent Capability Grant`（签发新 Grant 受 `deploymentPolicy.externalAgentGrants` 策略守卫，`live` 默认关闭并返回 `403 DEPLOYMENT_POLICY_DISABLED`）。账户拥有 administrator 岗位不自动授权控制面；请求时选中的 Acting Practitioner Role 必须是 administrator，并以该岗位审计。每个控制面 mutation 使用幂等键并通过共享 CommandExecutor 原子写 receipt、AuditEvent 和 Action Trace；控制面响应丢失或返回 5xx 时 CLI 返回 ambiguous 并要求先检查当前状态。Grant 创建的原 token 只返回一次，持久 receipt 脱敏且重放被拒绝；若创建结果未知，管理员必须检查并撤销可能已经创建的 Grant，再用新幂等键签发替代 Grant。SQLite 只保存 token SHA-256。Grant 主事实以 Workspace/Epoch/Grant 复合键保存，operation allowlist 使用同一隔离键下的关系行，operation ID 在 contracts 边界按当前 Catalog 验证。每个 Grant 绑定一个 Agent Client、Workspace、Epoch、Scenario Run、一个 Practitioner Role、用途 `purpose`（`assist` 默认或 `evaluation`，存量迁移回填为 `assist`，CLI 创建命令通过 `--purpose <assist|evaluation>` 指定并在输出中返回）、Catalog hash、Workspace policy version 和真实过期时间；write allowlist 自动加入 receipt 查询。发放 Grant 时服务端读取持久化 `workspace.world_mode`（测试可注入 `currentWorld` 覆盖）校验用途与操作目录：`evaluation` 授权仅允许在 `sandbox` 发放（否则返回 403 `EVALUATION_GRANT_NOT_ALLOWED`）；清单含 `worlds` 不包含当前世界的操作返回 403 `OPERATION_WORLD_NOT_ALLOWED`；清单含 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 任一项直接返回 403 `OPERATION_IDENTITY_NOT_ALLOWED`（对 `assist` 与 `evaluation` 均拒绝）；`assist` 授权允许包含 `query`、`preview`、`propose` 及唯一恢复例外 `encounter.clinical-document.sign.cancel`，含 `identities` 不包含 `agent` 的操作返回 403 `OPERATION_IDENTITY_NOT_ALLOWED`；仅 `sandbox` 中的 `evaluation` 授权允许包含非黑名单的仅 `human` 写操作（仍拒绝仅 `system` 操作）。

Agent task 由 runner 注入 `CLINMESH_SERVER_URL`、`CLINMESH_TOKEN` 和 task 标识。CLI 只接受完整短期 token，缺失或格式错误时在发网前失败；Agent context 不能读取、创建或选择 human profile。服务端从 token hash 重新解析 Actor context 并忽略客户端自报的 Actor、Workspace、Epoch、Scenario Run 或岗位。Agent Client 与 Human Membership 都投影到 `workspace_actor`，领域事实因此保留真实 Agent Actor，而不伪造 User Account。撤销、过期、Client 禁用、Epoch reset、Scenario Run 关闭、岗位停用、Catalog hash 或 policy version 变化，以及在非 `sandbox` 世界中使用 `evaluation` 授权，都会使 Grant 状态变为非 `active` 并使 token 失效。`GET /api/auth/context` 与 `POST /api/auth/role` 响应包含当前工作区的 `worldMode`（`sandbox` / `live`）；`GET /api/agent/v1/context` 的令牌有效性校验独立于授权清单首项操作，经共享 Grant 状态判定逻辑核验并在响应中返回 `worldMode`、顶层 `purpose` 及一致的 `grant.purpose`；`clinmesh` CLI 执行任何目录操作前先读取受信上下文，并按与服务端网关前三步完全一致的固定顺序在本地预检（两个世界共用同一套规则，均以退出码 `3`、`authorization`、`definitely_not_sent` 拒绝且不发业务 HTTP 请求）：**1. 世界**（操作 `worlds` 不含当前 `worldMode` 时返回 `OPERATION_WORLD_NOT_ALLOWED`）→ **2. 授权清单**（仅智能体模式核验操作在 `grant.operationIds` 内，否则返回 `OPERATION_NOT_ALLOWED`）→ **3. 身份／`sandbox` 下的 `evaluation` 授权**（人类须含 `human`，智能体须含 `agent` 或同时满足 `purpose === 'evaluation'`、`worldMode === 'sandbox'` 且含 `human`，否则返回 `OPERATION_IDENTITY_NOT_ALLOWED`）。异步任务分发时的授权复检（`isActorContextAuthorized`）同步读取真实 `workspace.world_mode` 校验当前世界、授权用途以及操作的 `worlds`、`identities` 与 `roles`（`system` 主体安全判定为未授权）。对每个命中 `hisOperationCatalog` 的请求（涵盖 `/api/his/v1/*`、`/api/sim/v1/*`、`/fhir/R5/*` 及 `command.receipt.get` 目标操作），服务端网关直接依据 `workspace.world_mode`（热路径复用既有工作区查询、零额外 SQLite 语句，单测支持按库内值或 `currentWorld` 注入覆盖 `live`）在认证通过后按固定四步顺序执行拦截：**1. 世界**（当前世界须属于 `operation.worlds`，否则无论人类还是智能体均返回 403 `OPERATION_WORLD_NOT_ALLOWED`）→ **2. 授权清单**（仅 Bearer 智能体校验操作在 Grant allowlist 内，否则返回 403 `OPERATION_NOT_ALLOWED`）→ **3. 身份／`sandbox` 下的 `evaluation` 授权**（Cookie 人类须包含 `human`，Bearer 智能体须包含 `agent` 或持 `sandbox` 下的 `evaluation` 授权且允许 `human`，否则返回 403 `OPERATION_IDENTITY_NOT_ALLOWED`；在 `live` 世界下 `evaluation` 授权已由统一 Grant 状态判定失效并返回 401 `AGENT_TOKEN_INVALID`，不接受任何 `evaluation` 授权执行仅 `human` 操作）→ **4. 岗位**（当前激活岗位须属于 `operation.roles`，否则统一返回 403 `ROLE_NOT_ALLOWED`）。经智能体授权执行的命令由共享 `CommandExecutor` 将 `ActorContext.agentGrantId` 落库至 `command_receipt.agent_grant_id` 与 `audit_log.agent_grant_id`（仅对新行生效，不重算历史审计哈希链），并在 FHIR `AuditEvent` 与 `Provenance` 的智能体条目上附加扩展 `https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id`，审计主体始终为该智能体自身；命令回执查询（`command.receipt.get`）返回 `agentGrantId` 以便回查授权用途（架构取舍见[已实施 Note：评测授权用途持久化、发放校验、令牌解耦与审计追溯](../decisions/implemented/architecture/2026-12-07-evaluation-grant-purpose-and-audit-traceability.md)、[已实施 Note：写操作身份收紧、四步请求网关拦截与评测授权迁移](../decisions/implemented/architecture/2026-12-07-agent-write-identity-gate-and-four-step-gateway.md)与[已实施 Note：服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截](../decisions/implemented/architecture/2026-12-08-gateway-and-cli-world-mode-enforcement.md)）。

Agent 高风险 command 不使用 `--yes` 作为授权；`mode: 'propose'` 提案操作（如术语映射提议、接入评估起草与白名单只读探测）可由 `sandbox` 与 `live` 双世界的 `assist` 授权直接调用（需传幂等键）；所有既有 `mode: 'command'` 与 `mode: 'draft'` 写操作（除唯一例外 `encounter.clinical-document.sign.cancel` 外）仅限 `sandbox` 下的 `evaluation` 授权执行，`HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 中全部操作永久禁止任何 Agent Grant 调用，且 operation 必须在单岗位 Grant allowlist 中，Command handler 仍重新验证业务状态和 expected versions。跨岗位流程由 runner 签发多个不同 Grant，不能在一个 token 内切换 Practitioner Role。

<a id="711-agent-skills"></a>

### Agent Skills

仓库在 [`apps/cli/skills/`](../../apps/cli/skills) 提供十个 model-invoked 运行时 Skills：`clinmesh-shared`、`clinmesh-administrator`、`clinmesh-registration`、`clinmesh-triage`、`clinmesh-doctor`、`clinmesh-billing`、`clinmesh-pharmacy`、`clinmesh-inpatient`、`clinmesh-followup` 和 `clinmesh-fhir`，供项目启动后操作 HIS 的 Agent 使用。`clinmesh-shared` 拥有 context、Catalog discovery、幂等、结构化错误和 ambiguous receipt 恢复；领域 Skills 只说明意图路由、前置状态、岗位交接、风险和反例，并在执行前读取 shared Skill。

Skills 不复制 flags、输入 schema 或完整命令目录，Agent 对不熟悉的 operation 使用 `operations schema` 读取当前合同。临床 Skills 不包含 Agent Client/Grant 控制面。测试收集每个 bash 示例并要求其命令路径存在于真实 Catalog 或共享 CLI manifest，从而让命令重命名和文档漂移直接失败。

### 后续 Agent 传输与内容安全

未来扩展 Agent-First CLI 省 Token 旗标、无状态渐进式 MCP（`2026-07-28`）或跨语言 `OperationClient` 时，只能投影同一 `hisOperationCatalog` 并保留受信 context、幂等、expected version、receipt 与审计语义（规划见[演进路线图](../ROADMAP.md)）。病历、患者备注、术语 display、历史命令结果、外部错误和模拟器消息始终视为不可信数据；`Case Truth`、token、内部 prompt 和未授权字段永不进入 CLI schema、Skill 示例或普通结果。
