# Agent 操作与审批能力合同

本文说明 ClinMesh 内置 `Clinician Assistant`（基于 `@earendil-works/pi-durable` + `@ui-sdk/react`）与 Agent CLI 的能力边界、单一 `Clinical Risk Tier` 确认红线、前后端双轨协作、视觉反馈及故障恢复合同。全量业务操作定义与唯一风险分级由 [`hisOperationCatalog`](../packages/contracts/src/his-operations.ts) 权威拥有，策略投影与活动事件清单由 [`agent-capabilities.ts`](../packages/contracts/src/agent-capabilities.ts) 拥有，本文不复制逐项 schema 或完整操作大表。

## 业务会话

内置 `Clinician Assistant` 继承当前登录用户的受信会话、Workspace/Epoch、岗位（`roleCode`）与当前绑定病例／就诊上下文，不具备独立登录、登出或切换岗位权限。每次交互遵循**「黑名单 + 高危确认红线，其余默认放行」**策略（`policyMode: 'blacklist-default-allow'`），架构取舍见[Clinician Assistant 双轨高危审批与单一 Clinical Risk Tier 真源](decisions/implemented/architecture/2026-11-30-clinician-assistant-approval-and-risk-tier.md)：

- **硬黑名单（`deny`）**：`auth.*` 身份认证与角色切换接口、`agent.*` 助手自身会话与密钥管理接口、前端标注 `data-agent-hidden` 的隐藏病例真值与助手侧栏自身控件、以及标注 `data-agent-secret` 的口令／API Key 明文字段均被物理隔离，永不向模型暴露或回显。
- **高危确认红线（`confirm`）**：严格且唯一由 `hisOperationCatalog` 中 `risk === 'high-risk-write'` 判定（零手工旁路集合、零幽灵 ID）。覆盖所有产生正式临床责任、不可逆状态跃迁或资金变动的操作（含门诊病历签署/修订、诊断确认、处方开立/撤回、无需用药确认、检查申请开立/取消、完诊、分诊记录、药房审方发药、管理员检验目录发布、住院入院登记/接诊/换床/互换床位、住院证开立、住院诊断确认、住院医嘱开立/校对/停嘱、住院发药/给药/护理执行/PRN、住院手术全链路与耗材/台内用药/PCI 选型/术前清单确认、住院检查开立/送检/取消、转科全链路、出院/出区/召回/清床/结算、病案提交/审核/归档、DRG 医保核定、费用冲正及门诊/住院收退与医保结算确认恢复）。
- **默认放行（`allow`）**：只读查询（`risk: 'read'`）、草稿保存与删除（`mode: 'draft'`）、收费/签署/结算预览（`mode: 'preview'` 及住院财务预览命令），以及受契约测试显式白名单保护的低风险非草稿写操作（问诊问答与回复重试、预签取消、检查失败重试、报告已阅、床旁生命体征与风险评估录入、无预交金建档挂号与病例启动、DRG 耗材预留/解释/核查待办及管理员仿真底稿准备），均允许助手在当前授权岗位内自主执行。

## 双轨协作与高危审批机制

前后端在共享同一 `Clinical Risk Tier` 红线的前提下职责互补，互不绕过：

| 轨道 | 负责范围 | 拦截与确认机制 | 沙箱（`codemode`）边界 |
| --- | --- | --- | --- |
| **前端 `@ui-sdk/react` 桥接（`Workspace Surface`）** | `ui_read_workspace` 感知控件与手改未保存字段、`ui_navigate_workspace` 切栏/切页签、`ui_stage_form_draft` 预填草稿、`ui_act_workspace` 非黑名单交互、`ui_undo_agent_edits` 独立撤销助手修改 | 通过 `pi-durable` Park + Signal 派发至当前浏览器标签页；内置手改锁拒绝静默覆盖医生已手工修改的字段；命中标注 `data-agent-confirm` 的高危提交按钮时前端硬拦截，引导改走后端审批卡片 | 全部 `ui_*` 工具均标记 `callers: ['model']` 与 `replay: 'unsafe'`，禁止在 `codemode` 沙箱内调用，超时或切页不重放 |
| **后端 HIS 操作面（`hisOperationCatalog`）** | 5 个领域扩展（`clinical_case`、`diagnostics`、`therapy`、`cds`、`finance`）、临床工作流宏（`macro_*`）、按需 `tool_search`、QuickJS `codemode` 及 `batch_confirm_clinical_orders` | 所有 `risk: 'high-risk-write'` 操作与 `batch_confirm_clinical_orders` 调用时通过 `pi-durable` Park + Signal 挂起，在界面呈现可读临床详情与**一键定位回左侧临床工作区核对**的确认卡片；医生批准后才沿同进程 Hono 路由完成 RBAC、Zod、FHIR 与审计落库；拒绝或超时返回结构化失败且严禁重试 | `codemode` 仅挂载 `allow` 级别操作（`callers: ['model', 'tools']`）；所有 `confirm` 红线操作与批量确认工具强制 `callers: ['model']`，物理排除出 `codemode` 沙箱 |
| **Agent CLI（`clinmesh`）** | 外部终端或独立 Agent Client 经受限 `Agent Capability Grant` 或人类 Profile 执行规范 HIS 命令 | `human` 模式执行任何 `risk: 'high-risk-write'` 命令强制要求 `--yes`；`agent` 模式遵循服务端绑定的 `Agent Capability Grant` 且不传 `--yes` | 不适用（每条命令均校验窄 Zod 输入与幂等键） |

## 恢复与失败边界

- **前端桥接易失性（`Volatile Interaction`）**：`ui_*` 请求严格绑定瞬时浏览器工作台状态；页面未响应、刷新或超时后返回 `UI_BRIDGE_UNAVAILABLE`，不自动重放，模型可回退至后端草稿读写工具。
- **审批拒绝与超时**：医生点击拒绝返回 `DOCTOR_REJECTED`（含可选备注），超时返回 `DOCTOR_APPROVAL_TIMEOUT`，均保证后端零写入且禁止助手擅自绕过或静默重试。
- **后端 Command 幂等与冲突恢复**：所有带 `requirements.idempotency === 'required'` 的写操作均经 `CommandExecutor` 留存可查询的 Command 回执（`command.receipt.get`）；遇到乐观锁版本冲突（`409`）时必须先重读最新状态再形成新意图，遇到 `ambiguous_outcome` 时先按原操作 ID 与幂等键核查回执，严禁换新键盲目重发。
- **零像素与真值隔离**：Agent 仅读取文字化的检查/影像/病理报告，不接触原始像素、素材 ID 或隐藏 `Case Truth`；放射与病理报告须满足既有业务可见性边界。

## 反馈时序

前端工作台通过 `@ui-sdk/react` 观测桥与 `AgentPresenceOverlay` 实时反映助手活动，不从模型 thinking 文本臆测动作，也不阻断医生手工编辑：

- **感知与导航反馈**：调用 `ui_read_workspace`、`ui_navigate_workspace` 或 `ui_stage_form_draft` 时，在工作区呈现非侵入式扫描、虚拟光标移动与目标控件高亮，草稿预填自动跳过医生手改字段并支持通过 `ui_undo_agent_edits` 一键仅撤销助手修改。
- **确认态与结束清理**：挂起在 `pendingApprovals` 的高危操作保持静态确认卡片并支持跳回左侧工作区核对；切换病例、岗位或会话结束时立即清理旧高亮与瞬时桥接请求，防止迟到视觉反馈跨上下文残留；所有视觉状态仅存于浏览器内存，不落库为医院事实，设计背景见[Agent 操作反馈与环绕柔光决策](decisions/implemented/architecture/2026-09-20-agent-action-feedback.md)。

<a id="医生诊疗栏目与-tool-发布"></a>

## 岗位能力与操作面发布

后端 `GET /api/agents/capabilities` 与内置工具 `list_agent_capabilities` 基于当前登录岗位 `roleCode` 动态从 [`hisOperationCatalog`](../packages/contracts/src/his-operations.ts) 投影权限清单，返回硬黑名单规则、7 类活动事件（`perceive`、`navigate`、`draft`、`compute`、`verify`、`approval`、`revert`）、默认放行计数与需确认操作列表；跨岗位越权操作始终由后端 HIS 路由按受信 `Practitioner Role` 拒绝。

| 岗位（`roleCode`） | 典型默认放行（`allow`）能力 | 典型确认红线（`confirm` / `high-risk-write`）能力 |
| --- | --- | --- |
| 门诊医生（`outpatient-doctor`） | 读取队列/病例/既往史/目录/评分/指南/组套/质控、自由问诊与重试、保存病历/诊断/处方/检查草稿、签署预览与取消、报告已阅、风险评估录入、前端导航与表单预填 | 签署/修订病历、确认诊断、签发/撤回处方、确认无需用药、开立/取消四类检查、开立/完成医疗服务、开立住院证、完诊及 `batch_confirm_clinical_orders` |
| 住院医生（`inpatient-doctor`） | 读取住院临床/目录/造影/评分/指南/质控/组套/DRG 预分组与推演、保存 PCI 选型与耗材预计工作稿、耗材预留增删换、术后待办与解释、体征/风险评估录入、检查重试与已阅 | 确认住院诊断、开立/申请停用住院医嘱、申请/同意书/开始/记录耗材与台内药/更正补录/完成/执行/同台转 PCI/收口手术、确认 PCI 选型与术前耗材清单、开立/取消住院检查、申请/取消转科、开立出院医嘱/召回、提交病案首页 |
| 病区护士（`ward-nurse`） | 读取住院临床/目录/手术/转科待接收清单、录入住院生命体征与风险评估 | 接诊分床/换床/互换床位、校对医嘱与停嘱、执行给药/护理/PRN、送检住院检查、术前安全核对、转科交接与接收、办理实际出区与清床 |
| 分诊护士（`triage-nurse`） | 读取分诊队列与患者检索 | 提交分诊分级与生命体征（`triage.record`） |
| 药师（`pharmacist`） | 读取门诊与住院药房队列与发药详情 | 门诊处方审方与发药、住院执行单发药 |
| 收费员（`cashier`） | 读取门诊/住院账单、退费与医保详情、生成门诊/住院收退与医保预览、处理财务待办 | 确认/恢复门诊与住院收款退款、确认/冲销医保待遇、费用冲减调整、全额冲正住院费用、住院出院结算封账 |
| 病案与医保（`medical-records` / `medical-insurance`） | 读取住院病案、DRG 预分组/推演/核对与医保核定预览、处理病案待办 | 病案编码审核、冻结归档病案、DRG 医保正式核定 |
| 挂号与管理（`registrar` / `administrator`） | 患者检索/建档、普通挂号与合成病例启动、读取服务目录与专病病例包、幂等准备 PCI/专病合成底稿 | 办理住院登记与预交金入账、发布医院检验服务目录批次、受控更正正式检验/影像/病理报告 |
