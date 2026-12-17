# 临床助手能力与协作指南

本文说明 ClinMesh Web 工作台内置 `Clinician Assistant`（基于 `pi-durable` 与 `@ui-sdk/react`）的实际能力边界、黑名单默认放行策略、前端协同操作、视觉反馈时序与人工审批恢复。可执行权限分级与事件清单由 [`agent-capabilities.ts`](../../packages/contracts/src/agent-capabilities.ts) 与 [`hisOperationCatalog`](../../packages/contracts/src/his-operations.ts) 唯一权威定义，架构边界见[Agent 接入与能力边界](../architecture/agent-integration.md)。

<a id="业务会话"></a>

## 业务会话与能力策略

在临床工作台右侧抽屉、左侧 `AppRail` 的全屏聊天空间（`/chat`）或个人智能体空间（`/agents`）新建会话时，助手自动绑定当前登录人类的工作空间、Epoch、岗位与当前打开病例（如已选定）。用户可在输入栏通过 `@` 快速附带当前病例的结构化实体（体征、问诊、检验、影像、功能检查、病理、用药）、按会话开关「可视化与产物（`presentationEnabled`）」（临床抽屉默认关闭以保持门诊极速响应、`/chat` 与 `/agents` 默认开启），也可点击消息打开不污染主上下文的 Side Chat，或在标题栏打开 **Context Inspector** 实时查看 8 类降序 Token 构成（占比 `≥ 75%` 时一键触发 `/compact`）与每次模型调用耗时；对话支持按住／连续语音听写（由阿里云百炼 Paraformer 或浏览器 Web Speech 提供，仅填入草稿不自动发送）。个人智能体空间（`/agents`）同步展示当前岗位实时能力清单、“我的产物（Artifacts）”版本库及个人临床记忆（支持 `approved` / `disabled` / `dismissed` 状态切换）。

临床助手实行「**黑名单 + 高危确认红线，其余默认放行**」（`blacklist-default-allow`）策略，并在助手标题栏的“能力与边界”菜单动态呈现 `GET /api/agents/capabilities` 返回的当前岗位实时清单：

- **硬黑名单（永久禁止）**：`auth.*`（认证与切岗）、`agent.*`（会话与模型密钥管理）、`[data-agent-hidden]`（未公开 `Case Truth` 与助手侧栏自身控件）、`[data-agent-secret]`（密码与 API Key 字段）。
- **默认放行**：当前岗位授权范围内的临床数据读取、工作区页签切换与页面读取、未保存表单草稿预填与服务端草稿保存、预签／完诊质控核验、QuickJS `codemode` 并行只读／草稿编排、`tool_search` 按需工具发现及确定性临床宏。
- **高危确认红线（一键审批）**：严格以 `hisOperationCatalog` 的 `risk: 'high-risk-write'` 为全系统唯一 `Clinical Risk Tier` 真源（与 human mode CLI `--yes` 共享同一分级，覆盖门诊病历签署/诊断确诊/检查检验开立/处方签发/完诊、分诊记录、管理员目录发布以及住院医嘱开立与停嘱/发药给药/手术全链路与耗材/冲正/住院检查/转科分床/出院结算/病案归档/DRG 核定等全部不可逆正式写入），调用时一律经 `pi-durable` Park 挂起等待登录医生一键审批，且物理排除出 QuickJS `codemode` 沙箱（详见[双轨高危审批与单一风险真源决策](../decisions/implemented/architecture/2026-11-30-clinician-assistant-approval-and-risk-tier.md)）。

<a id="医生诊疗栏目与-tool-发布"></a>

## 内置能力与工具分层

内置临床助手不再受外部宿主 32 个平铺工具上限限制，而是通过“按需发现 + 宏聚合 + UI 桥接 + 批量确认”四层组合覆盖当前岗位全量授权操作：

| 能力类别 | 代表工具 | 权限层级 | 行为与边界 |
| --- | --- | --- | --- |
| 感知与只读核查（`perceive`） | `ui_read_workspace`、`macro_clinical_briefing`、`doctor_case_get`、`inpatient_ward_monitoring_read`、各类只读临床查询 | 默认放行 | 读取当前工作区控件、未保存人工输入、病例摘要、全病区床位监护摘要、报告文字、生命体征、指南专题与确定性评分；永不返回 `Case Truth` 或影像／切片像素 |
| 界面导航（`navigate`） | `ui_navigate_workspace`、`ui_act_workspace` | 默认放行 | 在问诊、病历、诊断、检验检查、处方及住院各阶段页签间切换与展开面板 |
| 草稿起草与问诊（`draft`） | `ui_stage_form_draft`、`macro_consultation_ask`、`macro_clinical_document_patch_draft`、`emit_clinical_suggestions`、各类 `*.draft.set` 工具 | 默认放行 | 自动起草或随问诊增量更新结构化病历、诊断、处方与检查申请草稿，产出可执行追问与后续操作建议卡片（自动避开医生手改字段且禁止根据口头对话杜撰体格检查）；`macro_consultation_ask` 封装一步虚拟患者问诊 |
| 沙箱编排与目录发现（`compute`） | `codemode`、`tool_search`、`read_clinical_playbook`、`list_agent_capabilities`、`macro_search_clinical_catalog`、`macro_outpatient_write_preflight` | 默认放行 | 在 QuickJS 沙箱中并行执行只读／草稿／预览查询、按岗位延迟检索 `hisOperationCatalog` 并查阅精简 `Clinical Playbook` |
| 预签与完诊核验（`verify`） | `macro_safety_completion_audit`、`encounter_clinical_document_sign_preview`、`encounter_completion_preview`、`encounter_clinical_quality_read` | 默认放行 | 核查首版病历签署前提、七项完诊阻断项、双层事中临床质控与风险评分 |
| 高危正式提交（`approval`） | `batch_confirm_clinical_orders`、病历签署、诊断确诊、处方／医嘱签发、完诊、出院与收退款 | 一键确认 | 自动经 `pi-durable` Park 挂起并渲染结构化临床确认卡片（展示操作摘要、关键业务明细与参数预览），等待登录医生批准后提交共享 Command |
| 撤销助手修改（`revert`） | `ui_undo_agent_edits` | 默认放行 | 一键撤销助手对当前前端表单的全部修改，完整保留医生自己的手工编辑内容 |
| 可视化与产物展示（按会话开关） | `load_ui_guidelines`、`show_widget`、`create_artifact`、`read_artifact`、`update_artifact` | 开启后只读放行 | 仅在 `presentationEnabled` 开启时挂载；在隔离沙箱 iframe 内呈现交互式临床图表、评分卡与多版本文档产物，支持晋升保存、历史版本对比恢复与单文件离线 HTML 导出，严禁反向写回草稿或 HIS Command |
| 协作画布（可选，默认关闭） | `Artifact`、`ArtifactData`、`ArtifactComments`、`oa_list_files`、`oa_read_file`、`oa_write_file` | 显式启用后放行（个人空间优先） | 在「设置 → 开发者 → 协作画布」或 `/agents` 显式开启后生效；提供演示文稿、电子表格、协同文档、数据看板、无限白板、界面画板、设计系统、动态短片与自由应用页共 9 类可交互编辑、批注双向回传与多格式导出文档；文件工具严格限定于本机独立存储目录，对 HIS 临床状态严格只读且严禁写入真实患者隐私 |

关键运行时约束：

- **医生手改保护与非破坏草稿**：助手通过 `@ui-sdk/react` 写入 `Staged Draft` 或在门诊「随问诊记录」伴随模式下增量更新病历草稿前，均严格跳过医生未保存手改字段，禁止根据口头问诊杜撰 `体格检查`，并在字段标题栏提供「定位原话 / 确认 / 撤回」溯源控制；草稿保存不等同于正式临床签发，伴随轮次内物理禁止触发任何高危审批或自动向患者发问。
- **零像素阅片门禁**：助手只读取已签发报告文字，返回载荷不含素材 ID、来源 UID 或像素；放射影像或病理切片仍须由医生在浏览器阅片器中实际渲染后确认已阅。
- **多任务并发控制**：助手运行期间，用户可在输入框选择转向（`steer`）或排队追加（`followUp`），也可随时撤回排队消息或一键停止当前生成与挂起的 UI／审批等待。

<a id="反馈时序"></a>

## Agent Presence 视觉反馈时序

当临床助手执行工作区感知、导航、预填或发起审批时，`apps/web/src/shell/agent-presence-overlay.tsx` 与 `agent-presence-store.ts` 依据七类活动事件渲染非阻塞的 **Agent Presence** 特效层（可在“设置 → 外观”随时开启或关闭，系统减少动效偏好下自动减弱动画）：

- **感知与计算（`scan` / `region-glow`）**：在工作区边缘绘制流光边框与温和扫描线，直观提示助手正在读取可见病例或执行预检，不锁死或抢夺人工输入框焦点。
- **导航与表单起草（`cursor-click` / `cursor-fill`）**：使用独立虚拟光标与元素高亮定位目标页签或字段，草稿写入完毕后自动退出特效，不人为延迟真实业务操作。
- **等待人工确认（`approval-beacon`）**：当高危写入挂起等待确认时，保持静态审批提示卡片与目标定位引导，明确展示待提交的业务明细与风险级别；批准或拒绝后立即清理提示，并在业务拒绝或版本冲突时如实呈现错误原因。
- **一键撤销（`revert-flash`）**：执行 `ui_undo_agent_edits` 后以短暂提示确认已回退助手填写并保留人工修改。

## 问诊中的候选专病辅助

开启「随问诊记录」后，助手可以在正式诊断确认前依据公开对话预加载候选专病辅助。候选以“待排／预加载”独立显示于患者专病弹层和右侧伴随区，附来源原话、建议追问、排雷项目和声明的指南入口；不会自动展开弹窗或切换页签。候选不代表确诊，不能填补缺失的客观评分输入或授予治疗权限。医生可点击查看原话、查阅指南或“本次忽略”；忽略持续覆盖本次就诊，刷新和换助手会话仍保持一致，正式规则命中后同包正式状态接管展示。

助手通过 `record_consultation_clues` 记录带原话引用的线索并直接获得本轮候选内容，提交与病历草稿保存独立。患者否认、本人／家属、当前／既往及医生提问保持区分，未问到不会当作否认。候选能力范围由各包显式声明，未声明的包不预加载；既有手动启用和正式临床提交继续遵守原审批门禁。详细合同见[候选专病预加载](../architecture/clinical-decision-support.md#问诊线索驱动的候选专病预加载)。

## 异常、冲突与恢复

- **审批拒绝与过期**：人类医生拒绝审批卡片后，助手立即收到明确的拒绝结果，不会自动绕过或重复提交同一高危动作；刷新页面、切换患者或点击停止会中止当前瞬时 UI 桥接等待，后端无半成品写入。
- **版本冲突与质控警示**：若等待确认期间发生并发修改导致 `expectedVersion` 冲突，或命中第二层 `Clinical Quality Alert`，共享 Command 返回结构化错误；医生或助手须先重读最新状态、补齐诊疗依据或显式填写 `Clinical Override` 后再重新确认。
- **结果未知（`ambiguous_outcome`）**：网络中断或 5xx 导致正式写操作结果未明时，页面与 CLI 统一遵循原 `operationId + idempotencyKey` 的 `command receipt` 查询恢复流程，禁止直接换键重发；详情见[输入、输出与恢复](../architecture/agent-integration.md#79-输入输出与恢复)与[连续办理私稿与逐项原回执恢复](../architecture/clinical-workflows.md#连续办理私稿与逐项原回执恢复)。
- **开发期自检反馈**：开发环境中若触发 Dev Watchdog 连续失败或摩擦预警，侧栏会呈现脱敏的反思卡片，开发者确认保存后写入本地 `.dev-reflections/` 供后续优化工具契约与提示词，亦可直接忽略。
