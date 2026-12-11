# Agent Note: Clinician Assistant 双轨高危审批与单一 Clinical Risk Tier 真源

Status: implemented

## Problem

> 本记录的内置助手临床写工具、审批卡获批后写入与会话凭据转发路径已由[内置助手只提出建议与页面责任控件强制人工激活](./2026-12-10-assistant-proposals-and-human-page-responsibility.md)取代；以下保留原决策的取舍依据。操作目录的单一风险分级继续有效，页面责任标记不新增风险等级。

> 注：本记录中关于 QuickJS `codemode` 默认常开及允许在 `codemode` 内执行草稿（`draft`）、预览（`preview`）与非高危写入操作的条款，已由[pi-codemode 收敛为默认关闭的可选只读执行策略](./2026-12-07-codemode-optional-readonly-policy.md)部分取代（现行策略下代码执行默认关闭且仅限管理员开启后编排 `mode: 'query'` 只读查询）；本记录关于单一 `Clinical Risk Tier` 真源与前后端双轨互补审批的决策继续有效。

在 ClinMesh 转向 `@ui-sdk/react` + `@earendil-works/pi-durable` 新主干后，高风险临床与财务操作的审批边界出现了三类架构分歧与安全漂移：

1. **提案分歧**：[Clinician Assistant 前后端双轨协作提案](../../proposed/architecture/2026-11-28-clinician-assistant-ui-sdk-park-bridge.md)主张内置助手只走前端 `data-agent-confirm` 原位确认而不挂载后端写工具，而实际落地实现及[后端操作面提案](../../proposed/architecture/2026-11-28-backend-operation-projections-and-progressive-guidance.md)需要后端全量 HIS Operation 投影、批量确认与统一风险分级。
2. **双轨风险源与幽灵 ID**：除 `hisOperationCatalog` 的 `risk: 'high-risk-write'` 外，`agent-capabilities.ts` 额外维护了手工集合 `EXTRA_CONFIRMATION_OPERATION_IDS`，并混入了 4 个不存在于目录的幽灵操作 ID（`inpatient.orders.issue`、`inpatient.orders.stop`、`inpatient.medication.dispense`、`inpatient.bed.assign`）；`agent-his-tools.ts` 的 `formatApprovalTitle` 也存在 3 处同类幽灵 ID。
3. **住院与管理高危提交缺口**：住院医嘱开立/校对/停嘱、住院发药/给药/护理执行/PRN、手术与高值耗材全链路、费用冲正、住院检查开立/送检/取消、转科、接诊分床/换床/互换床位、病案提交/审核/归档、DRG 医保核定、分诊记录及管理员检验目录发布在目录中仅标为 `risk: 'write'`，导致内置助手默认放行且可在 `codemode` 沙箱中直接执行。

## Decision

正式确立**“单一 `Clinical Risk Tier` 真源 + 前后端双轨互补审批”**架构合同，部分取代上述两份 `proposed` 提案中关于审批模式与风险分级的未决表述（其余前端上下文工程、Ambient Mode 与未来 MCP/CLI 演进内容仍由原提案保留）：

1. **`hisOperationCatalog` 为全系统唯一 `Clinical Risk Tier` 真源**：
   - `packages/contracts/src/his-operations.ts` 中每个操作的 `risk` 字段（`read` / `write` / `high-risk-write`）是跨内置 `Clinician Assistant`、CLI（human mode `--yes`）与后续 MCP 注释的唯一风险分级真源。
   - 彻底移除 `packages/contracts/src/agent-capabilities.ts` 中的 `EXTRA_CONFIRMATION_OPERATION_IDS` 旁路集合，使 `requiresClinicianConfirmation(op)` 严格等价于 `op.risk === 'high-risk-write'`；`agent-capabilities.ts` 与 `agent-his-tools.ts`（含 `APPROVAL_TITLE_MAP` / `APPROVAL_SUMMARY_MAP`）严禁出现目录外幽灵 ID，由契约测试强校验。
   - 将全部 47 项不可逆或具正式临床/财务/管理责任的住院、分诊与目录发布操作统一晋升为 `risk: 'high-risk-write'`（全库共 90 项 `high-risk-write`）；其余 34 项非草稿/非预检 `risk: 'write'` 操作（财务预览命令、问诊问答与重试、预签取消、检查失败重试、报告已阅、床旁体征与风险评估录入、无预交金建档挂号/病例启动、DRG 耗材预留/解释/核查待办及管理员仿真底稿准备）在契约测试中以显式分类白名单锁定，新增写操作不得静默滑入默认放行。
2. **前后端双轨分工与防盲点审批边界**：
   - **前端 `@ui-sdk/react` 轨道（`Workspace Surface`）**：通过 `pi-durable` Park + Signal 桥接负责工作区感知（`ui_read_workspace`）、栏位/页签导航（`ui_navigate_workspace`）、保护手改字段的草稿预填（`ui_stage_form_draft`）、普通非黑名单交互（`ui_act_workspace`）与独立撤销（`ui_undo_agent_edits`）；对标注 `data-agent-confirm` 的高危界面按钮执行前端硬拦截，防止助手绕过审核直接点击提交按钮。
   - **后端 HIS 轨道（`hisOperationCatalog`）**：以“黑名单 + 高危确认红线，其余默认放行”为策略；`auth.*` 与 `agent.*` 属于硬黑名单永不暴露；只读、草稿、预览与白名单内准备操作可由模型直调或在 QuickJS `codemode` 沙箱中并行编排；所有 `risk: 'high-risk-write'` 操作及 `batch_confirm_clinical_orders` 强制标注 `callers: ['model']`（物理排除出 `codemode` 沙箱），调用时经 `pi-durable` Park + Signal 挂起并渲染结构化确认卡片（附可读临床详情与一键跳回左侧工作区核对入口），医生拒绝或超时后零写入且严禁助手擅自重试。
3. **跨操作面与运行时 Skill 同步**：
   - `apps/cli/skills/clinmesh-shared/SKILL.md`、`apps/cli/skills/clinmesh-inpatient/SKILL.md`、`apps/cli/skills/clinmesh-triage/SKILL.md` 与 `apps/cli/skills/clinmesh-administrator/SKILL.md` 与目录变更同 diff 同步，明确 human mode CLI `--yes`、Agent mode Capability Grant 与内置助手确认卡片共享同一 `risk: 'high-risk-write'` 判定；产品级操作与恢复合同归口[临床助手能力与协作指南](../../../guides/agent-capabilities.md)。

## Alternatives considered

- **继续保留 `EXTRA_CONFIRMATION_OPERATION_IDS` 双轨白名单**：不可避免地产生幽灵 ID 与 CLI/内置助手风险判定漂移，住院医嘱与手术执行反复出现漏网高危提交。
- **禁止内置 `Clinician Assistant` 调用任何后端正式提交工具，全部改走前端 DOM 点击原位确认**：在门诊批量签署/确诊/开检、以及跨页签住院医嘱/手术/财务核对场景下，单靠前端 DOM 难以承载结构化版本绑定、批量一次确认与跨栏位依赖顺序编排，且会割裂前后端审计与幂等回执。
- **将全部 `mode: 'command'` 写操作无差别设为 `high-risk-write`**：会使自由问诊（`encounter.consultation.ask`）、失败重试、报告已阅、草稿预签取消与病例准备等高频低风险步骤反复弹窗打断医生，损害可用性。

## Consequences

- `hisOperationCatalog`、`agent-capabilities.ts`、`agent-his-tools.ts`、CLI `--yes` 门禁与运行时 `apps/cli/skills/` 围绕单一 `Clinical Risk Tier` 收敛，零幽灵 ID，且所有不可逆住院与门诊临床/财务提交在模型直调时必走 Park + Signal 确认、在 `codemode` 沙箱内必被物理排除。
- 未来新增任何 `risk: 'write'` 的非草稿/非预检 HIS 操作时，契约测试白名单会立即提示开发者显式裁决其是否属于 `high-risk-write`，防止安全边界静默退化。
- 人机互信通过“前端手改锁 + `data-agent-confirm` 硬拦截 + 后端结构化确认卡片与左侧定位核对入口”共同保障；详细运行合同见[临床助手能力与协作指南](../../../guides/agent-capabilities.md)。
