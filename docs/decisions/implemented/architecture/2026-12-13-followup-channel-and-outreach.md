# Agent Note: 随访通道以受限单工作项代办、人工交付落盘与两级显式退订为边界

Status: implemented

## Problem

院后随访在未接外部通知端口的默认部署中，需要打通随访护士人工签发／交付入口与患者在中文 H5 完成院后随访说明（规则收集与人工复核）同意、结构化随访问答、转人工与两级退订的完整链路。若未在登记交付时核验已存在有效入口或未独立持久化外发与原始问答，会导致回复计时失真与运营台追溯缺口；若退订不区分“仅退出本专病随访”与“关闭本院全部自动随访通知”，会误关其他专病计划或破坏患者知情权。

## Decision

`longitudinal-care` 新增权威 `STRICT` 表 `care_outreach_attempt`（迁移 `0182_care-outreach-attempt.sql`），纳入 `table-ownership.ts` 与三路径 `canonicalStateHash`，独立记录人工电话／消息触达、可信交付依据、患者原始问答快照与取消状态，且绝不持久化明文入口令牌或 Cookie。`longitudinal-care` 向 `PATIENT_CHANNEL_PORT` 注册 `followup` 解析器，允许有权 `followup-nurse` 或责任 `outpatient-doctor` 签发与换领 7 天一次性入口 `/p/followup#<token>`（换领立即作废旧入口，患者死亡或计划终结拒签），并要求 `record-contact` 首次实际交付时已存在有效入口且同事务写入 `care_outreach_attempt`；能力矩阵在未接外部通知端口时明确标明 `outreachMode: 'manual-contact'` 与人工触达。`identity` 扩展 `PatientChannelPort.withFollowup` 锁定单人单工作项与 `system:patient-channel` 进程内白名单，挂载 `/api/patient-channel/followup` 及其 `consent`、`reply`、`handoff`、`withdraw-plan` 五条接口，并在 `apps/patient-h5` 以独立路由分发兼容 `/p/results`、`/p/followup` 与 `/p/previsit`。两级退订均须患者本人确认：退出本专病随访同事务撤销本 `care_plan`、同步 FHIR `CarePlan`、关闭计划变更与照护团队责任并取消其未完工作项与待投递外发，不影响其他计划与全渠道同意；关闭全部自动随访通知复用既有 `/api/patient-channel/consent/opt-out`，保留计划并阻断后续自动外发。详见[随访工作项与交付计时](../../../architecture/examinations-and-reports.md#随访工作项与交付计时)与[患者通道认证](../../../architecture/security-and-reliability.md#患者通道认证)。

## Alternatives considered

若将患者原始问答直接叠加覆盖在 `care_work_item.reply_payload_json` 而不建立独立的 `care_outreach_attempt` 权威表，人工电话联系、已读回执、多次外发与取消待投递无法分别留痕，后续接入外部通知端口回调也缺少承载实体。若在 `apps/patient-h5` 引入 React 或全量 `zod` 复用职工端表单组件，会破坏患者端轻量化包边界与首屏 gzip ≤ 1 MB 预算。

## Consequences

`apps/patient-h5` 在严格包边界与约 22 KB gzip 首屏体积内同时承载 `/p/results` 与 `/p/followup`，`/p/results` 既有路径零回归；新增受权只读操作 `longitudinal.work-item.outreach.list` 与 `clinmesh-followup` Skill 同步，供后续随访运营台右栏与获授权助手消费。外部通知端口自动外发与验签回调、跨计划目标合并重算、死亡离院批量取消与多轮随访智能体对话继续留给后续切片。
