# 临床助手能力与协作指南

本文说明 ClinMesh Web 工作台内置 `Clinician Assistant`（基于 `pi-durable` 与 `@ui-sdk/react`）的实际能力边界、黑名单默认放行策略、前端协同操作、视觉反馈时序与人工审批恢复。可执行权限分级与事件清单由 [`agent-capabilities.ts`](../../packages/contracts/src/agent-capabilities.ts) 与 [`hisOperationCatalog`](../../packages/contracts/src/his-operations.ts) 唯一权威定义，架构边界见[Agent 接入与能力边界](../architecture/agent-integration.md)。

<a id="业务会话"></a>

## 业务会话与能力策略

在临床工作台右侧抽屉、左侧 `AppRail` 的全屏聊天空间（`/chat`）或个人智能体空间（`/agents`）新建会话时，助手自动绑定当前登录人类的工作空间、Epoch、岗位与当前打开病例（如已选定）。用户可在输入栏通过 `@` 快速附带当前病例的结构化实体（体征、问诊、检验、影像、功能检查、病理、用药）、按会话开关「可视化与产物（`presentationEnabled`）」（临床抽屉默认关闭以保持门诊极速响应、`/chat` 与 `/agents` 默认开启），也可点击消息打开不污染主上下文的 Side Chat，或在标题栏打开 **Context Inspector** 实时查看 8 类降序 Token 构成（占比 `≥ 75%` 时一键触发 `/compact`）与每次模型调用耗时；对话支持按住／连续语音听写（由阿里云百炼 Paraformer 或浏览器 Web Speech 提供，仅填入草稿不自动发送）。个人智能体空间（`/agents`）同步展示当前岗位实时能力清单、“我的产物（Artifacts）”版本库及个人临床记忆（支持 `approved` / `disabled` / `dismissed` 状态切换）。

临床助手实行「**黑名单 + 高危确认红线，其余默认放行**」（`blacklist-default-allow`）策略，并在助手标题栏的“能力与边界”菜单动态呈现 `GET /api/agents/capabilities` 返回的当前岗位与当前运行切片实时清单：

- **硬黑名单（永久禁止）**：`auth.*`（认证与切岗）、`agent.*`（会话与模型密钥管理）、纯人类／系统专属高敏操作 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`（`identity.staff-account.create` 职工账号创建、`catalog.concept-mappings.{approve,reject,deprecate}` 术语映射审核、`inbound.dead-letter.discard` 入站死信丢弃、`admin.integration-assessment.confirm` 接入评估正式确认、`outpatient.case.direct-intake` 门诊直入接诊、`evidence.external-report.ingest` 外部报告入账、`evidence.finding-link.{record,revoke}` 跨期病灶定锚写／撤、`care-team.transfer` 诊疗责任移交与 `admin.model-usage.feature-quotas.{read,update}` 功能级模型配额治理；其中 `admin.model-usage.feature-quotas.read` 为显式登记的管理员人类专属查询例外，两项连同其余黑名单操作彻底排除出内置助手与包括 `sandbox` `evaluation` 在内的全部外部 Agent Grant）、`[data-agent-hidden]`（未公开 `Case Truth` 与助手侧栏自身控件）、`[data-agent-secret]`（密码与 API Key 字段）。此外，诊间拉起（`POST /api/his/v1/launch/context-exchange`）与服务端加密凭据接口（`/api/settings/v1/credentials/*`）显式排除出 Agent 操作面。
- **默认放行（含 `propose` 提案模式）**：当前岗位与已启用模块切片授权范围内的临床及管理只读查询、工作区页签切换与页面读取、未保存表单草稿预填与服务端草稿保存、预签／完诊质控核验、`mode: 'propose'` 非生效提案提交（仅创建待人工审核项而不改动已生效业务状态，具备幂等键、回执与审计，详见下节）、`tool_search` 按需工具发现及五大确定性临床宏；工作区级可选只读代码执行（`codemode`）默认关闭，由管理员在「设置 → 模型与服务商」开启后仅用于并行编排只读查询（`mode: 'query'`），所有 `draft`、`preview`、`propose`、`command`、问诊宏与偏好记忆提议始终仅允许模型直接调用。
- **高危确认红线（一键审批）**：严格以 `hisOperationCatalog` 的 `risk: 'high-risk-write'`（不含硬黑名单项）为全系统唯一 `Clinical Risk Tier` 真源（与 human mode CLI `--yes` 共享同一分级，覆盖患者建档与门诊挂号、门诊病历签署/诊断确诊/检查检验开立/报告已阅确认/床旁问答与风险评估/处方签发/完诊、分诊记录、管理员目录发布／部署策略修改／本地批次摄取以及住院医嘱开立与停嘱/发药给药/手术全链路与耗材/冲正/住院检查开立送检取消与报告已阅/住院护理生命体征与风险评估及床旁问答/转科分床/出院结算/病案归档/DRG 核定等全部不可逆正式写入），调用时一律经 `pi-durable` Park 挂起等待登录医生一键审批，且永久排除出可选只读代码执行（详见[双轨高危审批与单一风险真源决策](../decisions/implemented/architecture/2026-11-30-clinician-assistant-approval-and-risk-tier.md)与[可选只读代码执行策略决策](../decisions/implemented/architecture/2026-12-07-codemode-optional-readonly-policy.md)）。
- **按启用模块切片与运行世界动态收缩**：`hisOperationCatalog` 为每项操作声明归属模块 `ownerModule` 与适用世界 `worlds`。当某业务模块或可选插件关闭，或实例运行于 `live` 世界时，`GET /api/his/v1/operations`、`GET /api/agents/capabilities` 与内置助手延迟工具投影（`agent-his-tools.ts`）均经 `listActiveHisOperations` / `isHisOperationEnabled` 自动隐藏被禁用模块或仅 `sandbox` 的操作；`clinmesh` CLI 亦在发业务请求前按“世界 → 授权清单 → 身份／`sandbox` 评测授权”三步本地预检拦截（退出码 `3`），直连已禁用路由由 `ModuleHost` 返回 `503 MODULE_DISABLED`。同时，全部 8 项部署策略（`external-llm`、`cloud-and-browser-voice`、`remote-distribution`、`local-file-export`、`plugin-write-business-db`、`byok-model-keys`、`local-cli-credentials`、`external-agent-grants`）在关闭时统一拦截并返回 `403 DEPLOYMENT_POLICY_DISABLED`。

<a id="医生诊疗栏目与-tool-发布"></a>

## 内置能力与工具分层

内置临床助手不再受外部宿主 32 个平铺工具上限限制，而是通过“按需发现 + 宏聚合 + UI 桥接 + 批量确认”四层组合覆盖当前岗位全量授权操作：

| 能力类别 | 代表工具 | 权限层级 | 行为与边界 |
| --- | --- | --- | --- |
| 感知与只读核查（`perceive`） | `ui_read_workspace`、`macro_clinical_briefing`、`doctor_case_get`、`workspace_clock_read`、`admin_deployment_policy_read`、`admin_integration_assessment_read`、`inbound_sources_list`、`inbound_dead_letters_list`、`catalog_concept_mappings_list`、`evidence_external_report_list`、`evidence_finding_link_list`、`identity_staff_account_list` 等只读查询 | 默认放行 | 按当前岗位、启用模块切片与世界模式读取工作区控件、病例摘要、业务时钟、参考发布、部署策略、接入评估清单、入站数据源／死信元数据（不含原始报文）、术语映射队列、外部报告回执、病灶定锚与职工清单；永不返回 `Case Truth`、明文密钥或影像／切片像素 |
| 界面导航（`navigate`） | `ui_navigate_workspace`、`ui_act_workspace` | 默认放行 | 在问诊、病历、诊断、检验检查、处方及住院各阶段页签间切换与展开面板 |
| 草稿起草与问诊（`draft`） | `ui_stage_form_draft`、`macro_consultation_ask`、各类 `*.draft.set` 工具 | 默认放行 | 自动起草结构化病历、诊断、处方与检查申请草稿或预填未保存表单（避开医生手改字段）；`macro_consultation_ask` 封装一步虚拟患者问诊（底层 `encounter.consultation.{ask,reply.retry}` 操作仅限 `sandbox` 世界，`live` 下由世界门禁以 `OPERATION_WORLD_NOT_ALLOWED` 拦截） |
| 提案与受控探测（`propose`） | `catalog_concept_mappings_propose`、`admin_integration_assessment_propose`、`admin_integration_assessment_probe` | 默认放行（只创建待审项） | 对应 `hisOperationCatalog` 的 `mode: 'propose'`（`risk: 'write'`、`identities: ['agent', 'human']`、`worlds: ['sandbox', 'live']`、`idempotency: 'required'`）：智能体与人类均可批量提议院内术语映射、起草接入评估清单或对服务端登记白名单端点执行只读探测并写入草稿，走 `CommandExecutor` 留存幂等回执与审计，绝不改变已生效映射或已确认评估版本；`assist` Agent Grant 在双世界均可调用，但禁止在只读 `codemode` 中编排，正式审核或确认严格限定纯人类管理员执行 |
| 工具发现与可选只读代码执行（`compute`） | `tool_search`、`read_clinical_playbook`、`list_agent_capabilities`、`macro_search_clinical_catalog`、`macro_outpatient_write_preflight`、`codemode`（默认关闭） | 默认放行（代码执行需管理员开启） | 按当前角色与启用切片延迟检索 `hisOperationCatalog` 并查阅精简 `Clinical Playbook`；可选代码执行默认关闭（零挂载且不加载运行时），管理员开启后仅允许并行编排只读查询（`mode: 'query'`），草稿、预检、`propose` 提案与写入均只允许模型直接调用 |
| 预签与完诊核验（`verify`） | `macro_safety_completion_audit`、`encounter_clinical_document_sign_preview`、`encounter_completion_preview`、`encounter_clinical_quality_read` | 默认放行 | 核查首版病历签署前提、七项完诊阻断项、双层事中临床质控与风险评分 |
| 高危正式提交（`approval`） | `batch_confirm_clinical_orders`、病历签署、诊断确诊、处方／医嘱签发、完诊、出院、收退款、`admin_deployment_policy_update`、`local_ingestion_batch_ingest` | 一键确认 | 自动经 `pi-durable` Park 挂起并渲染结构化临床／管理确认卡片（展示操作摘要、关键业务明细与参数预览），等待登录医生或管理员批准后提交共享 Command；列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 的极高敏治理与直入操作彻底移出助手工具面，须由授权人类直接通过工作台或 CLI 执行 |
| 撤销助手修改（`revert`） | `ui_undo_agent_edits` | 默认放行 | 一键撤销助手对当前前端表单的全部修改，完整保留医生自己的手工编辑内容 |
| 可视化与产物展示（按会话开关） | `load_ui_guidelines`、`show_widget`、`create_artifact`、`read_artifact`、`update_artifact` | 开启后只读放行 | 仅在 `presentationEnabled` 开启时挂载；在隔离沙箱 iframe 内呈现交互式临床图表、评分卡与多版本文档产物，支持晋升保存、历史版本对比恢复与单文件离线 HTML 导出（受 `local-file-export` 策略约束），严禁反向写回草稿或 HIS Command |
| 协作画布（可选插件 `collaboration-canvas`，默认关闭） | `Artifact`、`ArtifactData`、`ArtifactComments`、`oa_list_files`、`oa_read_file`、`oa_write_file` | 启用插件与策略后放行（个人空间优先） | 独立可删的 L4 可选插件，须部署策略允许 `plugin-write-business-db` 后启用并在「设置 → 开发者 → 协作画布」（`/settings/developer/canvas`）或 `/agents` 开启（导出同时受 `local-file-export` 约束）；提供 9 类可交互编辑、批注双向回传与多格式导出文档；文件工具严格限定于本机独立存储目录，对 HIS 临床状态严格只读且严禁写入真实患者隐私 |

### 平台管理与院内集成目录操作速览（与 `clinmesh` CLI 共享）

平台管理、装配治理与院内集成能力均登记在 `hisOperationCatalog` 中，供 Web 工作台、内置临床助手（非黑名单子集）与 `clinmesh` CLI 共同调用（完整 CLI 示例与恢复码见[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md)与[院内接入评估清单与只读探测指南](integration-assessment.md)）：

- **药品目录恢复**：已选国家参考品规可按持久化 ID 精确重读名称、包装和途径，用于待签批处方刷新恢复；详见[处方目录合同](../architecture/orders-and-pharmacy.md#本院药房与国家参考目录分轨开具)。
- **业务时钟与参考目录**：`workspace.clock.read`（`GET /api/his/v1/workspace/clock`）、`reference.releases.list`、`reference.offline-inventories.list`（全部为 `query/read`）。
- **专病包正式安装与版本查询**：`admin.disease-packs.install` 为人类管理员专属高危写入，彻底排除出助手及全部外部 Agent Grant，经原幂等键恢复回执；安装不启用。`admin.disease-packs.versions.list` 按工作区只读查询永久保留的版本和证据。详细合同见[临床决策支持](../architecture/clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)，命令示例归[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md)。
- **专病包制品考卷**：`admin.disease-packs.exam.run` 为管理员 `query/read`，可按精确制品版本与判断时点校验，不安装或启用；报告中的仓库检查未运行标记必须保留，不能解读为十例回归通过。输入、结果与离线仓库检查边界见[制品考卷合同](../architecture/clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)。
- **专病包受信发布者**：`admin.disease-packs.trusted-publishers.list` 沿用管理员 `query/read` 身份与岗位边界，只返回发布者、密钥编号、算法和公钥指纹等公开摘要，不返回公钥原文、文件位置或配置原文。信任配置在启动时只读加载，运行时没有密钥写操作；详细边界见[只读信任配置合同](../architecture/clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)与[部署指南](deployment.md#专病包受信发布者配置)，命令示例见[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md)。
- **部署策略治理**：`admin.deployment-policy.read`（`query/read`）与 `admin.deployment-policy.update`（`command/high-risk-write`，仅人类管理员）。
- **院内术语映射工作流**：`catalog.concept-mappings.list`（`query/read`，支持 `--as-of` 按历史判断日期回看资格）、`catalog.concept-mappings.propose`（`propose/write`，人／智能体双世界可批量提议），以及列入硬黑名单的纯人类审核操作 `catalog.concept-mappings.{approve,reject,deprecate}`（`command/high-risk-write`，网关与数据库双重防自审）。
- **院内接入评估与白名单只读探测**：`admin.integration-assessment.read`（`query/read`）、`admin.integration-assessment.propose` 与 `admin.integration-assessment.probe`（`propose/write`，受服务端端点白名单、位运算 SSRF 守卫与 `DeploymentPolicy` 约束），以及列入硬黑名单的纯人类确认操作 `admin.integration-assessment.confirm`（`command/write`）。
- **内核入站可靠性运维**：`inbound.sources.list`、`inbound.dead-letters.list`（`query/read`，仅返回元数据与 `payloadSha256`，零原文外泄）、`inbound.backfill.trigger`、`inbound.dead-letter.retry`（`command/write`，允许管理员人类与白名单系统主体）及列入硬黑名单的纯人类丢弃操作 `inbound.dead-letter.discard`（`command/high-risk-write`）。
- **外部报告、病灶定锚与职工激活**：`evidence.external-report.list`、`evidence.finding-link.list`、`identity.staff-account.list`（`query/read`），`local-ingestion.batch.ingest`（`command/high-risk-write`），以及列入硬黑名单的 `evidence.external-report.ingest`、`evidence.finding-link.{record,revoke}`、`identity.staff-account.create`（返回 24h 一次性激活码，永不进助手上下文）与 `outpatient.case.direct-intake`。
- **科室值班与备班**：`admin.duty-roster.list`、`set`、`revoke` 仅向人类管理员开放，全部列入智能体硬黑名单。查询为 `query/read`，设置与撤销为普通 `command/write`；三项均不触发高危确认，CLI 设置与撤销须提供幂等键并支持原回执恢复。分级依据、访问及窗口合同见[科室值班与备班](../architecture/security-and-reliability.md#科室值班与备班)。
- **功能级模型配额与并发治理**：`admin.model-usage.feature-quotas.read`（`query/read`，显式登记的管理员人类专属查询例外）与 `admin.model-usage.feature-quotas.update`（`command/write`），两项均列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，仅允许人类管理员经工作台或 CLI 读写功能级开关、优先级、请求／Token／人民币上限与并发上限。

关键运行时约束：

- **临床动作提示**：只读提示按平台生命周期或包声明的受控动作上下文查询；包声明不授予写权限，也不能放宽既有 PCI 质控。输入和历史恢复示例见医生与住院 CLI Skill，详细合同见[统一时点提示卡](../architecture/clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)。
- **医生手改保护与非破坏草稿**：助手通过 `@ui-sdk/react` 写入 `Staged Draft` 前先感知页面当前值，支持独立撤销助手来源修改，不静默抹除医生正在编辑的内容；草稿保存不等同于正式临床签发。
- **服务端加密凭据与统一模型用量记账**：个人模型与语音 API Key 仅存于服务端独立加密文件（`.data/server-credentials.enc.json`），浏览器不存密钥；内置助手主对话、多步工具循环、压缩、侧边追问、连通性测试及 BYOK 调用统一计入 `ModelUsageService` 账本并受部署／工作区／功能三级 `ModelUsageControl` 配额、并发上限与后台占比保护控制。
- **零像素阅片门禁**：助手只读取已签发报告文字，返回载荷不含素材 ID、来源 UID 或像素；放射影像或病理切片仍须由医生在浏览器阅片器（可选插件 `imaging-viewer`）中实际渲染后确认已阅。
- **多任务并发控制**：助手运行期间，用户可在输入框选择转向（`steer`）或排队追加（`followUp`），也可随时撤回排队消息或一键停止当前生成与挂起的 UI／审批等待。

<a id="反馈时序"></a>

## Agent Presence 视觉反馈时序

当临床助手执行工作区感知、导航、预填或发起审批时，`apps/web/src/shell/agent-presence-overlay.tsx` 与 `agent-presence-store.ts` 依据七类活动事件渲染非阻塞的 **Agent Presence** 特效层（可在“设置 → 外观”随时开启或关闭，系统减少动效偏好下自动减弱动画）：

- **感知与计算（`scan` / `region-glow`）**：在工作区边缘绘制流光边框与温和扫描线，直观提示助手正在读取可见病例或执行预检，不锁死或抢夺人工输入框焦点。
- **导航与表单起草（`cursor-click` / `cursor-fill`）**：使用独立虚拟光标与元素高亮定位目标页签或字段，草稿写入完毕后自动退出特效，不人为延迟真实业务操作。
- **等待人工确认（`approval-beacon`）**：当高危写入挂起等待确认时，保持静态审批提示卡片与目标定位引导，明确展示待提交的业务明细与风险级别；批准或拒绝后立即清理提示，并在业务拒绝或版本冲突时如实呈现错误原因。
- **一键撤销（`revert-flash`）**：执行 `ui_undo_agent_edits` 后以短暂提示确认已回退助手填写并保留人工修改。

## 异常、冲突与恢复

四类患者自报事实均须医生采信；智能体可在 `clinical-changeset.propose` 的条目中附带独立 `reportedFactReferences`，医生采纳／直接修改时同事务采信确切事实版本。提出、预览、丢弃不采信；患者级、门诊与住院的事实采信均列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，内置助手与全部外部 Agent Grant（含 `sandbox` `evaluation`）不能代为采信；版本漂移整体回滚。医生无就诊单独采信入口归属 `clinmesh-doctor`，详见[临床证据合同](../architecture/clinical-decision-support.md#患者自报事实与草稿采纳)。

- **审批拒绝与过期**：人类医生拒绝审批卡片后，助手立即收到明确的拒绝结果，不会自动绕过或重复提交同一高危动作；刷新页面、切换患者或点击停止会中止当前瞬时 UI 桥接等待，后端无半成品写入。
- **版本冲突与质控警示**：若等待确认期间发生并发修改导致 `expectedVersion` 冲突，或命中第二层 `Clinical Quality Alert`，共享 Command 返回结构化错误；医生或助手须先重读最新状态、补齐诊疗依据或显式填写 `Clinical Override` 后再重新确认。
- **结果未知（`ambiguous_outcome`）**：网络中断或 5xx 导致正式写操作结果未明时，页面与 CLI 统一遵循原 `operationId + idempotencyKey` 的 `command receipt` 查询恢复流程，禁止直接换键重发；详情见[输入、输出与恢复](../architecture/agent-integration.md#79-输入输出与恢复)与[连续办理私稿与逐项原回执恢复](../architecture/clinical-workflows.md#连续办理私稿与逐项原回执恢复)。
- **开发期自检反馈（仅开发模式）**：仅在开发／测试环境（生产构建彻底剥离组件目录与工具调用反思代码，生产模式相关路由返回 `404`）若触发 Dev Watchdog 连续失败或摩擦预警，侧栏会呈现脱敏的反思卡片，开发者确认保存后写入本地 `.dev-reflections/` 供后续优化工具契约与提示词，亦可直接忽略。
