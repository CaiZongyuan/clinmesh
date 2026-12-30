# Agent Note: 门诊后台病历整理可靠性与助手通用工具治理

Status: implemented

## Problem

门诊医生完成多轮问诊后，病历起草存在两条共享待签批变更（`clinical-proposal`）但彼此独立的入口：后台病历整理（自动触发与手动重试）和临床助手对话工具。实测与代码核查暴露出两类结构性缺陷：

1. 后台整理路径中，`InvalidVisitFactSource` 抛出空消息并在持久化失败记录时触发 Zod `min(1)` 二次校验异常，加之 `schedule()` 未兜底异步拒绝，导致运行记录停留 `running`、重启后被覆写为“后台整理服务已停止”，甚至在无 `waitForIdle()` 的生产进程中触发未处理拒绝。逐轮原话校验发生在事务提交阶段且 `visit-fact-output.ts` 丢失 4 项跨字段约束；两个模型阶段共用宽泛超时且缺乏输出上限与推理预算区分；单轮失败阻断后续全部轮次与报告事件；新事件直接中止进行中的有效提取；零写入、来源全拒与签批暂缓均记为 `completed`；前端回顾与病历工具栏刷新滞后且缺少统一可恢复重试入口，文书 12 字段中的月经史与孕产史未纳入后台生成集合。
2. 助手通用工具路径中，`clinical_changeset_propose` 输入 schema 未约束各组规范路径前缀，错误返回缺乏纠错建议；空 `clinical_changeset_read` 与 `macro_outpatient_write_preflight` 未引导 `outpatient` + `caseId` + `expectedRev: 0`；生产环境缺失按用户消息隔离的硬循环保护；`doctor_case_encounter_review_read` 误用人类 Cookie 鉴权且 `readAssistantWorkLog` 未改用 `delegatingActorId`；病理目录压缩丢弃 `sourceProcedures`；宏检索零命中静默回落全量；绑定会话下 `tool_search` 仍暴露跨患者工具，且 `longitudinal.closure.*`、`agent-action.list` 与 `diagnostic-closure` 主体存在跨患者越界；基础只读、宏查询、UI 代填撤销以及 `propose_clinician_preference` / `ArtifactComments` / `dev_reflect_friction` / `mirage_exec` 等扩展存在虚假成功、孤儿 `pending` 或重放重复写风险。

## Decision

保留单一共享待签批内核（`clinical-proposal`）、Operation Catalog、受信委托与医生签批权，不新增专用病历工具，在两套解耦切片中完成治理并合流至最新 `main`（迁移顺延为 `0204_ambient-turn-extraction-state.sql`，位于 `0203_outpatient-multi-prescription.sql` 之后）：

1. **后台整理可靠性（`#1148`）**：
   - `InvalidVisitFactSource` 提供稳定错误码与非空默认消息；`ambient-trigger-service.ts` 对任意异常脱敏归一化并兜底落盘终态，`schedule()` 内部接管拒绝，`recoverInterrupted()` 不覆盖已知失败。
   - 恢复 `visit-fact-output.ts` 的必填 `subject` 与 4 项跨字段 `.refine`；`OpenAIChatCompletionsClient.completeJson` 支持结构化 `validate` 反馈（追加至 system 消息，保持末条消息为纯 `userPayload` JSON）并在预算内做 1 次纠正重试；`consultation-facts.ts` 在模型输出边界执行连续逐字原话校验，二次失配整轮拒绝且零部分写入。
   - 分离 `consultation_history_increment`（`35s / 20s / 1024`）与 `background_draft`（`40s / 25s / 1536`）的超时、输出上限与推理预算，仅对已确认支持的模型抑制额外推理（GLM 4.5 及以上用 `thinking` 关闭深度思考）并收紧预算，未确认的模型沿用部署超时且不设输出上限；遇 HTTP 400 时三项预算约束一起放开，重试成功才按模型记住；在 `previsit-agent.ts` 与 `byok-provider-resolver.ts` 中保留原始 `AI_TIMEOUT`/`AI_RESPONSE_INVALID` 错误码，区分超时、取消、替代、输出无效与停服并记录脱敏遥测。
   - 新增 SQLite `STRICT` 表 `ambient_fact_turn_state` 与 `ambient_case_state`（迁移 `0204_ambient-turn-extraction-state.sql`，归属 `agent-runtime`，无跨模块外键），按轮次独立维护状态与自动重试上限（不依赖 `actor_id`）；前序存在缺口时独立事件不阻塞，涉及更正的后续轮次标为待按序核对。
   - 按病例合并队列而非中止有效提取，不设合并轮数上限；临床事件类型与手动重试意图分开合并，互不覆盖；被暂停打断的整理视同暂停期间到达的事件，恢复后补跑（空暂停不触发）。
   - 区分 `no-changes`、`partial-applied`、`all-rejected`、`deferred-doctor-edit`、`deferred-signoff-preview`、`proposal-failed`、`needs-review` 等结果并严格依提议回执统计 `affectedFields`；补齐 `menstrualHistory` 与 `obstetricHistory`（严禁按年龄性别推断，仅接受患者本人原话）并采用多批覆盖及显式截断披露；每批独立计时，后续批次失败保留已完成批次；同一字段由后续批次在前批内容上续写，未保留前批原文的结果不覆盖并披露；未整理完的结果同样不覆盖内容更全的待审草稿。
   - 病历字段按“谁说的、说的是谁”核对来源：医生的话不作病史依据，亲属情况只进家族史；说话人改标使据旧标注起草的草稿过期，沿用既有过期机制。听写里的亲友按称谓识别，称谓在前一句段时识别不到。
   - 通过 SSE 推送后台状态迁移、服务端填充 `recordChanges[].sourceQuote`、病历工具栏支持所有可恢复状态原地重试并按 `draftId` 精确匹配来源（找不到时留空），并可按 `failedTurnIds` 只重试一轮，保持 `EncounterReviewWindow` 只读不变量。
2. **门诊助手通用工具治理（`#1149`）**：
   - 在 `clinical_changeset_propose`、`hisOperationCatalog`、`CHANGESET_INVALID_FIELD_PATH` 与 `apps/cli/skills/` 中同步规范路径前缀、各组示例、处方行级 `instructions` 与裸字段纠错提示；空 `clinical_changeset_read` 与 `macro_outpatient_write_preflight` 明确 `expectedRev: 0` 与单轨边界；系统提示注入当前绑定 `patientId`。
   - 在 `#clinicianAgentConfig` 配置 `maxTurns` 并启用生产默认生效的 `ClinicianToolLoopGuard`（覆盖 Zod 解析、HIS、宏、只读与 UI 工具），按消息隔离错误计数，允许可纠正参数/查体引文错误做 1 次修正，对权限/范围/单轨拒绝停止重试，对 `409` 与不确定 `5xx` 给出先重读/核对回执引导。总调用数在放行时占用，并行调用不能越过上限；锁定的写工具只在读取结果确实含所需版本号、提议列表或原命令已完成的回执时解锁，工具调用成功但相关子项失败不算；`5xx` 错误附带 `receiptLookup`（原 `operationId` 与幂等键）；写请求发出后断连或回执无法解析记为 `WRITE_OUTCOME_UNKNOWN` 并按不确定写入处理。免审批提议执行失败、`ask_patient` 患者回复失败均以 `isError` 带原错误码返回。运行中追加的消息按新消息重新计数。
   - `GET /api/his/v1/doctor/cases/:caseId/encounter-review` 改用 `identity.resolveActorContext` 支持合法委托只读，`readAssistantWorkLog` 在委托场景下使用 `delegatingActorId` 读取医生会话，保持 `pause`/`retry` 仅人类医生可调用。
   - 保留病理目录压缩输出中的 `sourceProcedures`；`macro_search_clinical_catalog` 零命中返回空数组并区分未筛选、未开展、截断与子查询失败（全失败标 `isError: true`），修复 2 字中文诊断查询受 `min(3)` 拦截的问题，短关键词在完整院内目录上匹配；`catalog.clinical.read` 与诊疗回顾的压缩输出用 `total`／`truncated` 与 `omitted` 说明被裁掉的条数；其他宏查询改用 `Promise.allSettled` 保留主数据。
   - 按角色、工作面、启用模块与患者绑定过滤 `allowedTools` / `tool_search`，单患者会话移除跨患者列表与搜索工具；绑定会话对省略的 `patientId`/`patient`/`encounter` 自动注入受信值，对显式冲突严格拒绝 `AGENT_SCOPE_CONFLICT`；新增 `LongitudinalScopeLookupPort.findClosurePatientId`，补齐 `longitudinal.closure.list`、`longitudinal.closure.read`、`agent-action.list` 与 `subjectKind: 'diagnostic-closure'` 的绑定作用域与无 `scopeResolver` 降级 fail-closed 校验；`agent_action_propose` 补齐角色目标操作要求与 `issue.path` 错误，并在 `doctor.case.get` 压缩输出保留重试版本字段。
   - 修复 5 个基础只读工具、`ui_stage_form_draft`、`ui_act_workspace` 与 `ui_undo_agent_edits` 的虚假成功；`propose_clinician_preference` 复用共享 `pendingApprovalIds` 跨会话去重并清理取消/过期孤儿；`ArtifactComments` 改为 `replay: 'unsafe'`；`dev_reflect_friction` 关闭与 `mirage_exec` 非零退出正确标 `isError: true`；建立 4 层 98 工具目录回归测试套件。

## Alternatives considered

- **新增专用门诊病历草稿工具**：拒绝。会复制共享字段注册表、幂等回执与权限逻辑，增大工具面并制造第二套状态机。优化现有 `clinical_changeset_propose`、`clinical_changeset_read` 与 `agent_action_propose` 更深且统一。
- **单纯延长全局模型超时或放宽引用为模糊匹配**：拒绝。掩盖推理失控与幻觉证据，破坏临床事实溯源红线。
- **在 `EncounterReviewWindow` 弹窗内直接添加暂停/重试按钮**：拒绝。已有只读设计合同与单测明确锁定诊疗回顾弹窗为只读视图，操作入口统一收敛至病历工具栏并对齐服务端提示文案。
- **固定合并轮数上限**：拒绝。每次续跑都对应一个真实事件，达到上限会静默丢失最后到达的回答；事件停止后循环自然结束。
- **把 `devReflection` 放开到生产环境充当循环守卫**：拒绝。`devReflection` 仅做软文本提示且按 `toolName:code` 连续计数，无法硬拦截改名重试或 Zod 校验循环。

## Consequences

- 后台整理异常、超时、单轮引用失配与重启恢复均保留原始问答与已完成回执，不再阻塞独立事件或造成进程级未处理拒绝，医生可在病历页原地观察状态变化并重试。
- 门诊助手在单患者会话内不能再通过 `tool_search`、列表接口或 `longitudinal.closure.*` / `agent-action.list` 触达其他患者，且能通过委托读取回顾、按合法前缀起草并安全与医生手改共存。
- 迁移 `0204_ambient-turn-extraction-state.sql` 增加两张 `STRICT` 表并更新迁移测试清单；在 6.8 GiB 内存受限宿主上运行全量 `typecheck` 需显式使用 `NODE_OPTIONS=--max-old-space-size=4096` 与 `--concurrency=1`。
- `ambient.readForEncounterReview` 仍复用门诊 `responsible()` 约束（仅针对活跃未完诊病例读取听写），后续若需在已完诊只读回顾展示听写片段需单独评估可见边界。
