# 门诊业务流程

本文定义现场普通门诊从患者物化、挂号分诊、受控自由问诊（含语音听写与朗读）、12 字段结构化病历签署、诊断确认到七项完诊门禁与已完诊病例时间线的状态机和恢复边界。门诊处方与药房交接见[处方、医嘱与药事](orders-and-pharmacy.md)，医技申请、预付费门禁与报告已阅见[检验、检查与报告](examinations-and-reports.md)，收费与医保见[收费、结算与医保](billing-and-insurance.md)，专病算子与事中质控见[临床决策支持与质控](clinical-decision-support.md)。

## 诊前补充病史

全院挂号在同一事务内经 [预问诊端口](../../apps/server/src/modules/previsit/ports.ts) 创建任务。患者提交时冻结[交接包](../../packages/contracts/src/previsit-task.ts)。接诊时门诊接收这一版，尚未提交的任务按接诊时刻自动交出并标记患者未核对。交出后拒绝新增回答与更正。已兑换的入口可独立补充资料，至完诊、退号或入口失效为止。医生接诊后可从 `outpatient.previsit.read` 的 `handoff` 读取，未问项按事实 ID 引用同版 `visitFacts`。

`previsit-only` 预设由创建方指定本院患者、就诊标识和就诊日，可选提供挂号卡。创建接口仅供进程内使用。签发和兑换沿用患者通道。带页面标识和患者 Cookie 的 `GET /api/patient-channel/previsit/task` 返回任务进度、原话及交出后的回执。独立预设通过同路径 `POST` 携带当前 `revision` 发送 `message` 或 `submit`。全院患者继续经下述会话提交。隔离与版本取舍见[预问诊任务与交接](../decisions/implemented/architecture/2026-12-17-previsit-task.md)。

挂号回执可签发 `/p/previsit` 一次性入口。`GET /api/patient-channel/previsit` 返回身份步骤、当前对话或收讫状态。全院沙盒可另附本次患者角色卡。`POST` 接受选择身份、文字回答、更正或提交。核对前可继续补充，问答关闭后仍按原有权限补传资料。

`GET /api/patient-channel/previsit/task` 返回开场、患者原话、每轮回复和任务可见的事实版本。模型经多步工具循环动态加载 Skills 与专科知识，判断下一问、意图、交互控件、事实修订、潜在现场风险和收束，并通过 SSE 下发 `progress`、`preview`、`complete` 与 `error`；提交前候选事实不向医生端泄漏。命令以 `Idempotency-Key`、`revision` 与 `expectedFactsVersion` 落库，完成事件丢失、断流重试、双击提交或服务重启均可自动对账且不重复写入。识别到潜在紧急风险时仅记录优先原话与疑似风险时间供医生端重点展示，不触发患者端告警、自动插队或强制终止。模型不可用、预算耗尽或格式错误时仅留原话，任务内部按轮记录降级类别，患者通道与交接包不返回这些诊断。会话隔离和恢复见[预问诊会话与事实批次](../decisions/implemented/architecture/2026-12-18-previsit-agent.md)，全链路融合取舍见[融合智能预问诊、就诊事实与医生交接](../decisions/implemented/architecture/2026-12-22-unified-previsit-fusion.md)。

黄金案例选择“AI 自动完成预问诊”后，系统在挂号事务内先受理模拟患者的主诉、症状经历、已知病史和用药记忆，挂号成功即可进入医生站。后台按工作区问诊模型配置一次整理有原文依据的就诊事实，随身资料经独立通道提交。医生从“诊前交接”查看模拟自述、来源和待核实信息，按原规则选择是否导入未签署病历。模型不可用或整理失败时保留原始自述。医生提前接诊时冻结已收到的内容，迟到的模型结果不能覆盖交接。

“亲自体验预问诊”保留患者 H5 多轮问答、补充和核对提交。助手每轮最多调用模型 12 步、调用工具 24 次。接近上限时，助手优先记录本轮明确事实，预留一次工具调用来选择下一问或收尾，最后一步用于生成回复。预算耗尽时保留患者原话，监控按轮显示具体原因、已用步数和工具调用次数。

真人多步问诊与自动整理共用[逐条事实校验](../../apps/server/src/modules/previsit/fact-input.ts)和候选工作区。模型补充的非合同元数据不进入病历。每条事实须通过主体、概念、状态、原话出处和写入规则检查，错误项不影响同批其他合格事实。自动整理只采信本人自述，同一概念状态冲突时保留原话供医生核实。无可采信事实时按原话交接。

两种方式共用[任务处理流程](../../apps/server/src/modules/previsit/task-action.ts)、版本校验、就诊事实与冻结交接包。浏览器经患者凭证访问，模拟患者仅在沙盒内使用已绑定的模拟通道，不签发浏览器凭证。[多轮自动验收](../TESTING.md#冻结自然语言验收用例运行器)独立驱动模拟患者和助手，医生工作站不触发该流程。

首次接诊在同一事务绑定本次挂号已答内容，缺少会话也可接诊；流式输出期间接诊会立即锁定唯一回执并标明未完成核对，晚到结果不得改写交接，反向顺序下医生复用已核对版本，交接后患者追加的内容作为补充记录与原交接区分保存。`outpatient.previsit.read` 按门诊医生岗位和当前病例照护权限返回冻结交接包、填写人、未整理原话、补充记录与逐轮原话，医生端同时读取经识别的外部资料摘要。病历页顶部单行参考条默认收起并透出主诉／风险／待核验徽标（按病例记忆展开态），仅在首次可导入时自动弹窗一次，按七项白名单核对并逐项追溯导入病历草稿；医生修改导入字段后撤回保留其手改，签署前后清晰区分患者自述与医生采信。患者自述在采信前不进入评分和红线。黄金案例模拟统一复用多步问诊逻辑并记住上次选择，医生提前接诊即停止后台模拟。授权与回执见[患者通道认证](security-and-reliability.md#患者通道认证)。

## 冠心病门诊首例

全院沙盒由医生或管理员选择一个合成主例或同主诉对照。合成岗位可自动挂号和分诊，医生本人开始首诊后才按专病号别绑定适用的专病包。签署初步诊断和首诊记录后可以按条件开具检查。冠心病专病号要求至少一项未取消的检查，处方与完诊均要求医生确认主诊断。不开药也要满足完诊条件。

### 已阅报告与同诊修订

门诊责任医生主动打开报告全文，按就诊、责任医生、报告与版本记录查看。已有签署病历且必要报告均已查看时，将检验原值和单位、功能检查与影像所见、病理报告原文按报告编号和版本整理成辅助检查建议。阅读只保存建议和依据。医生在病历头部一次采纳安全项，或逐条采纳、修改或忽略。报告决定与后台整理字段共用一次带预期版本的变更集编辑，签署另行执行。签署预演列明待复核报告，医生明确确认后同次签署并复核，版本冲突或失败不放行。

诊前随挂号提交的合成外院文字报告可由医生核对身份、日期、页码和原件，再单独采信所见。缺页时由责任医生登记人工补件待办。本院回报不会生成外院原件。胸痛建议回顾展示最近 30 个证据版本，当前建议可带入助手对话，旧建议只回放原版本解释及局限，不送入当前会话。

修订报告会使旧预演失效。重阅后沿同一申请的报告历史生成新版建议，保留其他报告的决定。只替换完整旧行，夹有批注的旧行须手动核对。签署时校验当前报告版本、旧摘要和逐字段复核状态，并冻结字段来源。原修订草稿中已变更的评估和处置需要分别核对。临床建议依赖当次有效线索，医生主动选择后才写入。依据、例外和验证见[同次门诊决策](../decisions/implemented/architecture/2026-12-14-same-visit-review.md)。

### 演示与岗位切换

[黄金案例](simulation.md)默认亲自体验预问诊，诊间默认 AI 患者，岗位自动办理。医生可在医患浮窗切换应答方，真人入口须由有权职工本人签发，诊前与诊间分别授权。真人面对面记录由医生确认。遇支付不明、拒付或风险提示时停在原任务人工处理。工作区重置复查活动演练及原就诊在途任务。

`pnpm dev:journey` 仍用于多窗口岗位脚本回归。脚本会话与独立患者端不共享登录，自动仿真不依赖脚本窗口。详情见[同次门诊决策](../decisions/implemented/architecture/2026-12-14-same-visit-review.md)。

## 闭环回诊

完诊病例页「检查结果闭环」中的 `longitudinal.closure.return-visit` 由闭环责任医生本人发起。以原 `Encounter.actualPeriod.end` 为起点，业务时钟经过 0 至 72 小时（含边界）可回诊。患者、责任、当前 Epoch 和原病例必须一致。已完成的场景运行随建档在同一事务内恢复，建档失败一并回滚。仍有在诊病例时拒绝重复接诊。

新病例沿用原科室和地点，以 `return-window` 直入首诊，关联原 Encounter。原文书修订入口锁定，原就诊可经既有授权病史读取。回诊挂号免收的范围见[收费门禁](billing-and-insurance.md#回诊挂号)。

认领、异常随访、外送和回诊按[浏览器私稿合同](storage.md#浏览器未提交私稿)隔离保存原输入和命令键。结果未知时，在原就诊选择「恢复原闭环操作」先查回执，仅在确认回执不存在时按原键重发。回诊成功或恢复成功后刷新原完诊病例详情和医生队列。

## 现场挂号与患者来源物化

### 普通现场挂号与资源边界

```text
管理员生成 Synthetic Case + 选定 Patient Persona
  -> 挂号员选择待挂号病例与科室/号别/诊室 -> Registration + Encounter + Account + 挂号 ChargeItem + Consultation (awaiting-triage)
  -> 分诊录入体征 Observation + Queue Task ready (awaiting-doctor) -> 负责医生接诊绑定责任
  -> 受控问诊 + 12 字段首版病历整理与正式电子签名 -> 确认主次诊断 Condition
  -> 独立医技申请收齐放行与报告查看 + 门诊西药/中成药多张处方（5 味自动拆方与本院/外延分张，签发即开放收费与药房调剂）或无需用药结论 + 可选签后病历修订草稿与线性 Composition 修订签名
  -> 七项完诊门禁与事中质控通过（不得残留未处理退回处方） -> Encounter completed -> 各张有效本院处方独立缴费发药与取消检查退款聚合收敛 -> Scenario Run completed
```

ClinMesh 实现现场普通门诊闭环，同一个 `Encounter` 贯穿挂号、分诊、首诊、医技检查与当日复诊，不为结果回报新建 `Encounter`；预约（`Appointment`）、号源时段（`Slot`）、急诊、退号与取消就诊不属于现场普通挂号状态机，不能从现场挂号状态反推其语义。

`Registration` 是持久领域事实。管理员生成 `Synthetic Case` 并选定 `Patient Persona` 后，挂号员从待挂号列表选择病例与挂号目录项，经 `registration.synthetic-case.start` 共享物化内核在同一事务内原子创建或关联 `Patient`、`Registration`、`Encounter`、`Queue Task`、`Account`、挂号 `ChargeItem`、`Consultation` 与 `Case materialization`，将病例置为 `awaiting-triage` 并移出待挂号列表、进入挂号记录与分诊队列。多挂号员以不同幂等键并发提交同一病例时仅一个 revision 条件更新成功，失败方收到受控冲突并刷新队列；管理员仍可直接启动 ready 病例。临时患者建档仅创建普通 HIS `Patient Identity`（院内患者号归属 `Patient`，门诊号归属 `Encounter.identifier`），不推导 `Synthetic Case`、`Case Truth` 或 `Patient Persona`。取舍见[挂号编号与完整性决策](../decisions/implemented/architecture/2026-10-20-registration-numbering-integrity.md)。

### 患者卡付费类型

医生队列与当前患者详情的可选 `payerType` 只读取 FHIR `Patient` 的付费类型扩展；收费模块启用时，经 `BillingPort.listInsuredPatientIds` 查询到的参保状态优先返回 `social-insurance`，模块关闭时不调用该端口。两处均无信息时省略字段，患者卡不显示付费类型标签。门诊模块不查询仿真表或合成档案。仅在 `sandbox` 装配的仿真模块经门诊定义的反向端口物化合成 `Patient`，将档案 `insuranceDisplay` 分类后与资源一同写入扩展；门诊、住院与 Epoch 重放共用此物化路径。`live` 世界读取医院系统入站提供的同一扩展，本仓库不实现入站映射。取舍见[患者付费类型来源与模块边界决策](../decisions/implemented/architecture/2026-12-10-patient-payer-type-module-boundary.md)。

### 院后复诊来源冻结与本院住院摘要白名单

院后门诊复诊通过挂号页患者检索复用同一 `Patient Identity`，创建新的 `Registration`、`Encounter` 与独立 `Consultation`。当该患者在当前 `Workspace/Epoch` 具有唯一有效的 `Synthetic Case materialization` 时，挂号事务将来源冻结写入 `outpatient_case_source`，外部可见既往史、`Patient Persona` 与 `clinical_request_source` 均沿此冻结引用读取；后续新增病例物化不改变已开始复诊的来源，多义来源不自动选择。原病例、`Profile Revision`、`Case Truth` 与 `Persona Revision` 不复制或覆盖，Epoch reset 后按新 Epoch 的物化事实重新绑定。

当前门诊责任医生的 `local-completed` 历史按临床日期混排本人经治的门诊完诊记录与同患者已出院住院摘要；纳入混排的住院记录必须同时满足当前 `Workspace/Epoch`、同一 `Patient`、行政状态 `departed | cleared` 且 `Encounter` 为 `discharged | completed`。住院摘要严格实行白名单投影：仅含入出院时间、最新正式住院诊断、已完成手术及可用冠脉造影结论、正式药物医嘱（保留停嘱状态供历史用药判断，不作为当前处方）以及已签发检验检查结论与结果；未出院记录、其他患者、其他 Epoch、影像／切片素材标识与 `Case Truth` 不进入摘要。原 `/doctor/completed-cases` 病例库保持独立；医生从病例页「本院既往诊疗」展开列表与详情，诊疗建议将该摘要列为必读证据并按单包 12 KiB 的 UTF-8 字节预算无损打包。取舍见[门诊工作流拆分与院后复诊决策](../decisions/implemented/architecture/2026-11-12-outpatient-workflow-domain-split.md)。

## 受控自由问诊与回答恢复

### 对话聚合与隐藏诊断泄漏出口检查

`Consultation` 是病例级领域聚合，`Consultation Record` 按 append-only 保存对话轮次。`Synthetic Case` 启动时绑定 `Persona Revision` 并追加患者开场白；首次医生发言可同时开始首诊并绑定负责 `Practitioner Role`。每轮保存说话方、内容类型、来源（预留 `asr-import` 与 `external-sync`，当前无外部导入接口）、虚拟业务时间、参与 Actor 与患者档案修订。

患者对话模型的输入仅限固定档案、最近 40 个对话轮次、可见既往史、分诊体验、正式 `Specimen` 的类型与采集时间以及已签发检验报告（放射仅提供检查名称与时间而不含所见或印象，病理仅提供“会诊已受理”）。`Case Truth` 仅由档案生成器与独立泄漏出口检查读取，绝不进入回答模型上下文。出口检查规范化诊断术语修饰尾缀、数字写法与常见简称：命中本次隐藏诊断术语时重新生成一次，再命中则替换为安全患者应答落库；档案中既往已知诊断允许正常陈述。边界见[患者档案对话决策](../decisions/implemented/architecture/2026-09-16-patient-persona-dialogue.md)与[已知既往诊断边界决策](../decisions/implemented/bug-fix/2026-10-06-persona-known-diagnosis-boundary.md)。

### 待答互斥、请求复用与未知结果恢复

未回答的医生发言阻止追加下一条医生发言，但病历、医技、诊断与处方模块保持可用。检验报告签发或更正时追加引用固定 `DiagnosticReport` 版本的报告卡片，卡片不充当文本回答，也不阻断在途生成。患者代理接收实际对话与采血经历，自动插入的报告卡、检验值和结论不随回报或医生已阅进入患者模型。医生在对话中告知结果后，患者可依据该轮原话回答。每次回答尝试共享自开始起的 30 秒期限，失败或结果未知时保留已落库医生发言。

回答执行按受信 `Workspace/Epoch` 与待答医生轮次协调：`ask`、同键重发及重叠补答共同复用单次生成，各自独立校验授权、输入冲突并保存自身回执。在途回执状态为 `executing` 并含已存发言；相同幂等键回放已终止意图时直接返回原回答或原失败／未知终态（含档案缺失 `404` 与档案过期 `409`），绝不重新推理。

`consultation.replyAttempt` 返回医生轮次、起止时间、`executing`/`blocked`/`succeeded`/`failed`/`unknown` 状态与安全错误码。控制或用量账本阻断返回 `409 MODEL_CONTROL_BLOCKED` 并保留问题，恢复后仅在原期限内且授权与病例有效时接续。刷新或新 retry key 在原尝试仍活动时加入等待，不切模型或延长期限；原尝试终止且问题仍待答时，须由医生以新幂等键发起明确补答意图才使用当前模型开启新尝试，不重复提交问题。HTTP 断连不取消已接受生成；runtime 关闭主动取消并等待收束，重启将已派发未确认的执行标为 `unknown`（`AI_TIMEOUT` / `CONSULTATION_REPLY_UNKNOWN`）且不自动补答，仅明确未派发的有效待办在原期限内恢复。复诊延续同一对话，完诊只读；Epoch reset 重放允许措辞变化（见[确定性与故障注入](simulation.md#104-确定性与故障注入)、[模型执行恢复](storage.md#模型执行恢复)与[模型请求控制与恢复决策](../decisions/implemented/architecture/2026-10-21-model-request-control-recovery.md)）。

### 门诊知情听写与医生口述

职工语音可用时，悬浮问诊的展开、紧凑与收起入口共用听写控制。仅当前责任门诊医生本人可以查看转写、标记说话人和变更知情状态。患者明确同意后开启，隐私暂停（P）立即停止本地采集并计次，恢复需本人操作。拒绝锁按病例跨业务日生效，重开返回 409 `AMBIENT_SCRIBE_DECLINED`；记录撤回拒绝后回到待知情，仍须重新同意。刷新和断连不自动恢复。查体专道需单独开启，限上游定稿、时间已知且完整落入专道采集区间的句段；停录时专道句段自动标为医生，其余未标句段按当前所选说话人标注。只保存转写及其状态，未知时间尾句仅供人工查看。

医生可将定稿且起止时间明确、时长为正的单句引用到同诊次助手输入框，核对后自行发送。助手只通过 `clinical-changeset.propose` 提交逐字原句与 `ambientSource`。普通听写限主诉、现病史、既往史、家族史和过敏史；查体发现仅接受专道原句。服务端核对患者、诊次、流、句序、原文和时间，查体失配或缺少核验端口返回 `422 PHYSICAL_EXAM_SOURCE_NOT_ALLOWED`。模型不可用时仍可查看转写、手工编辑。

提议与 `clinmesh-ambient-scribe` 待核实事实在同一事务登记，重复引用复用事实。中栏字段可展开原句、句序、时间和版本。查体始终以建议展示，不随批量采纳、普通手填或通用自报事实按钮采信。医生逐条采纳或指定草稿修改时复核原句与事实版本，失败整批回滚；版本冲突刷新供核对，保留本地输入，须显式重试。丢弃不采信，未采信事实不参与评分或红线。

按住口述独立于拒绝锁。医生聚焦病历字段后按住 Alt + 空格，松开后按原选区提交一次本人编辑，包括体格检查。换字段、切患者和取消放弃本次编辑；输入框不处理单键暂停。全页问诊、助手与口述共用一个麦克风。

## 十二字段结构化病历、专科病史策略与不可变签署修订

<a id="页头主诉投影与病历完备性质控"></a>

### 十二字段来源边界与页头主诉投影

门诊结构化病历覆盖主诉、现病史、既往史、月经史、孕产史、家族史、过敏史、体格检查、辅助检查、评估、处置与随访十二字段，由医生在工作台直接录入或在内置 `Clinician Assistant` 起草并经人工核对后保存。患者自述居家测量或外院结论应注明自述来源，不升格为本院客观检查；月经、孕产、家族与过敏事实分别归类，严禁依年龄、性别或婚姻推定阴性病史。

医生工作台页头主诉投影当前病例工作稿：未保存修改立即标记“未保存”，清空保持未记录而不回退分诊；刷新优先读已存草稿，无医生文书时才沿用分诊初记，签署后固定展示最高修订号的不可变文书；分诊原文与体征独立保留。

### 专科动态病史策略与不可变文书签署修订

`clinical_document_draft` 以 `expectedDraftVersion` 与 `Encounter` expected version 做 CAS 更新；十二字段每项上限 4,000 字，留空表示未记录（不自动补阴性／未孕或创建 `AllergyIntolerance`），首版签署允许处置与随访留空，填写时各至少两字。修订时两项必填，在诊期间，首份本院报告回传后的首次复签须与回传前最后一份已签病历比较，评估、处置、随访均须更新。病例详情以 `clinicalDocument.requiresReportUpdate` 提示该要求，提交时在事务内重新校验。回传前的勘误、此次复签后的修订和完诊后的修订沿用一般修订规则。各版沿用动态专科病史策略 `outpatient-history-v2`（通过 `clinicalHistory` 返回）：男性及未满 10 周岁女童默认收起（不隐藏已有内容），10 至不足 12 周岁可填；满 12 周岁（按挂号就诊日计）女性在 `GYN`、`OB`、`OBGYN`、`REPRO`、`BREAST` 专科且明确为临床初诊时，`menstrualHistory` 与 `obstetricHistory` 在签署预览、提交与修订中必填（缺失返回 `WORKFLOW_CONFLICT` / `CLINICAL_HISTORY_REQUIRED`）；普通门诊、专科随访及分类未知时可填并提示核实而不阻断。负责医生仅可在首次签署前通过 `PUT /api/his/v1/encounters/:encounterId/clinical-document/visit-kind`（不入 Agent Catalog）选定初诊／随访并附依据，写入专用 `Encounter.type` coding 并使旧预览失效；挂号费别与流程步骤不得推定临床初复诊，两项病史也不跨次自动复制。取舍见[动态病史要求决策](../decisions/implemented/feature/2026-11-09-contextual-clinical-history.md)。

签署预览固定 Actor 上下文、`Encounter` 版本、草稿正文与版本及问诊与临床病史上下文快照；正式提交重验依赖与 token，原子创建带稳定章节编码的不可变 FHIR R5 `Composition`、首 `entry` 为该 `Composition` 的自包含 `document Bundle` 与 `Provenance`，不直接完成 `Encounter`。每个病例仅允许一个根文书，`signed_clinical_document` 维护仅接受最新 `Composition` 的线性替代修订链，历史原件永久可读。

现代 `Consultation` 门诊病例将“已签署首版根文书”与“已签署的有效主诊断”作为开单前提并实行三分档：四类医技申请与无需用药结论允许任意非排除主诊断（`confirmed`、`provisional` 或 `unconfirmed`，专病号仍须先满足同诊报告复核安全线），处方签发严格要求主诊断核实状态为 `confirmed`，完诊按两档策略判定（门诊工作台主区按 `病历记录 -> 诊断 -> 检验检查 -> 处方` 排列，诊室实时问诊默认收起于底部操作栏居中位置与完诊按钮同行，并可展开为非模态可拖拽悬浮窗）：未签署首版病历时先返回 `409 CLINICAL_DOCUMENT_UNSIGNED`，已签署首版病历但尚无符合相应核实状态要求的主诊断时返回 `409 DIAGNOSIS_UNCONFIRMED`，统一约束四类医技申请签发、处方签发、无需用药结论确认及临床变更签批（草稿保存删除与专病医嘱组套预填在门禁前保持开放；无 `Consultation` 聚合的首期兼容门诊路径与住院医技不受影响）。首版根文书签署后，只要 `Encounter` 仍处于 `in-progress`，主接诊责任医生仍可经 `encounter.clinical-document.draft.set` 保存签后病历修订草稿（含插入放射／病理报告摘要），并在补充辅助检查、评估、处置或随访后经 `clinical-document.revise` 签署线性替代修订并同步草稿基线。取舍见[门诊首版病历签署与诊断前置开单门禁决策](../decisions/implemented/architecture/2026-11-23-outpatient-initial-document-signing-order-gate.md)与[门诊轻症观察与健康咨询无用药结案路径](../decisions/implemented/architecture/2026-12-28-outpatient-mild-observation-closure.md)。

## 门诊工作面与次要入口

门诊医生顶栏与队列共用本人事项查询 `GET /api/his/v1/clinical-changesets/my-items`。仅当前岗位负责且可读写的诊中病例显示未解决的处方、检验检查退回或取消。点击任一入口时以 `key` 重新查询，定位原病例、类别、签批组和下游状态序号。交班只读期不收件，已失效键返回 404。处理仍使用原组的修改后重签或放弃操作，提醒不提供处置动作，也不替代危急值提醒。

闭环报告的本人事项按闭环、报告和版本生成，顶栏与列表点击后以事项键复查，再打开[同一版本的报告详情](examinations-and-reports.md#闭环报告逐版复核)。切换岗位、患者或队列时关闭旧详情。未启用门诊的纵向预设只显示本人事项，直接按闭环读取报告。

门诊工作面保留可拖动、可收起的悬浮问诊，紧凑模式与外观设置继续可用，切换病历、诊断、检查或处方页签不关闭问诊。住院证、既往诊疗、专病组套、未命中专病包与心内评分通过二级入口访问。底部的核对入口显示签署对象与数量，医生在中部窗口核对后签署或返回修改。诊断与处方的小表完整展示记录，目录搜索仍在选取弹窗内。仅存在多个签署版本时提供历史入口，当前只读病历正文独立可见。检查行内动作、按需多选和报告已阅遵循[检验、检查与报告](examinations-and-reports.md#门诊检查操作入口)。取舍见[门诊减法与推荐批量确认退役](../decisions/implemented/simplification/2026-12-10-outpatient-subtraction-and-recommendation-retirement.md)。

病历记录、诊断、检验检查、处方使用文字页签，活动页以下划线标识。病历在主工作面单列逐行编辑。诊间问答可按语义归类为自述补充，逐字段提供原话、撤销和手改保护。暂停只影响病历整理。医生编辑过的字段需由本人选择是否追加。助手对话和诊疗建议分开，建议仅进入待签草稿，不能代为确认、签发或确认已阅。

队列在「在诊」内提供全部、等检查和报告已回三个筛选项。队列按授权后的当前页批量读取检查与付款进度，区分待缴费、检查中、部分回报和报告已回。新报告不替医生切换患者。医生主动选择已回病例时定位原就诊的待阅申请。

## 门诊诊断草稿与线性确认修订

参考诊断支持通过 `reference.diagnoses.search` 的 `conceptId` 精确读取当前目录名称与编码，未知或停用 ID 返回空列表。门诊共享待签批诊断及助手草稿刷新后按持久化 ID 恢复展示与编辑目标，不依赖当前搜索页；目录响应由共享 schema 校验。

门诊诊断基于版本化 `diagnosis_catalog` 受控 ICD-10 条目在 `diagnosis_state` 保存 1–8 条诊断、主次角色与可选备注，以 `Encounter` expected version 与单调 `expectedDraftVersion` 做 CAS；默认医院基线包与离线预览种子内置轻症观察、健康咨询与常见症状编码（`Z03.9`、`Z71.1`、`Z71.9`、`R05`、`R51`），既有工作区启动时通过 `INSERT OR IGNORE` 幂等回填缺失条目而不递增存量目录版本；保存草稿不创建 `Condition`，提交空 `entries` 显式丢弃草稿并递增版本而不改动已确认诊断。页内可变表格支持连续加入最多 8 项并维护唯一主诊断，医生编辑与采纳的智能体草稿统一保存到临床变更，由底部签批栏预演并提交。原推荐批量确认及其专用回执 HTTP 入口不再提供；已经提交的原命令回执保持不可变，检查取消／重试和已阅继续使用通用回执查询恢复。

诊断的主次角色（`primary` / `secondary`）与四态核实状态（`unconfirmed` 疑似/待查、`provisional` 初步诊断、`confirmed` 确诊、`refuted` 已排除）完全独立选择，界面不将未确诊次诊断另起「鉴别」类别（仅保留右侧 AI 诊疗建议卡片中的鉴别分析分段）；手工新增默认 `provisional`，专病包建议采纳默认 `unconfirmed` 且尚无有效主诊断时首条非排除建议自动落为主诊断，唯一限制为已排除诊断不能作为主诊断。医生可确认症状诊断，无需查明病因。助手不能代为确认。每条诊断的 `evidence` 可引用本次报告版本、外院采信事实及原件版本、已签署病历段落。保存和签署均核对归属与有效性，修订沿用原引用。正式确认要求恰有一个有效主诊断，在同一事务创建 `encounter-diagnosis` 类别的 FHIR R5 `Condition`、更新 `Encounter.diagnosis.use`、写入 `Provenance`、清空草稿并追加线性 `diagnosis_confirmation`（再次确认将上一版 `Condition` 标为 `verificationStatus=entered-in-error`）；读取诊断修订历史（`diagnosis.history` 与完诊 `diagnosisHistory`，含 `confirmedByDisplay`）时对已被取代的历史修订经 `vread(..., '1')` 还原当时快照，当前最新修订保持 `fhir.read` 乐观锁版本，并同步输出至完诊业务时间线；处方审方、病例库筛选与完诊门禁仅读取最新确认版本。

## 主接诊责任、完诊门禁与已完诊病例时间线

### 主接诊责任与七项完诊门禁

一个普通门诊 `Encounter` 同时只能有一名主接诊医生，由 `outpatient_case_responsibility` 按 `Workspace`、`Epoch` 与病例唯一记录首次分配的 `Practitioner Role` 与虚拟时间。无责任人的 `awaiting-doctor` 病例须先由接诊 Command 分配责任才开放临床写入，他人抢占接管返回权限冲突，完诊后纠错同样校验该持久责任。

`GET /api/his/v1/encounters/{id}/completion` 返回主诊断（按两档策略判定：存在有效未撤回／未退回处方、尚未正式记录无需用药、存在未处理药师退回处方、专病号同诊复核 `requiresSameVisitReview`、CDS 完诊质控红线／警示或未忽略的高危／阻断专病提示卡、或未闭合报告／异常或危急检验检查结果／未取消的自由文本放射或病理检查任一严格信号时，严格要求 `confirmed` 主诊断；仅当正式记录无需用药且上述严格信号均不成立——含全部结构化结果正常的常规检验／功能检查已闭合报告——进入轻症观察档，放行 `provisional`／`unconfirmed` 主诊断并标记「已录初步/观察诊断（无用药路径可完诊）」，零诊断一律阻断）、结构化病历已签署、必要报告已查看（冠心病专病号遵循[同次复核条件](#冠心病门诊首例)。其他号别已出报告均须已查看；启用 `longitudinal-care` 时预检展示可由本人承接的在途数量，提交同事务建立检查结果闭环、照护团队主诊和 FHIR Task，未启用时须全部出齐；无申请直接成立）、用药结论已记录（至少一张未撤回、未退回的本院／外延生效处方或正式无需用药结论，且病例内不得残留任何未处理药师退回处方）、无未处理草稿（诊断、医技或处方草稿均已清空或确认，且已签根文书后的 `clinical_document_draft` 与最新已签 `Composition` 正文无未提交修订差异，否则以 `target = 'clinical-document'` 阻塞）、处置完整与随访完整七项稳定编码；当病历、非排除主诊断、处置与随访均已完备、无处方草稿、无未处理退回处方、无严格档阻断且仅缺用药结论时，预览额外返回 `canConfirmNoMedication: true` 供完诊核对原位发起 `encounter.medication-conclusion.confirm-none`。`encounter.complete` 在 `BEGIN IMMEDIATE` 事务内忽略历史预览，重算七项门禁与急性胸痛完诊事中质控（见[临床决策支持与质控](clinical-decision-support.md#四大责任关口与红线警示双层规则)）并核对 `Encounter` expected version；任一缺失返回 `ENCOUNTER_COMPLETION_BLOCKED`，预览中 `reports` 列出当前报告版本与复核状态，完诊核对展示其中尚未复核的报告。责任医生签署完诊时一并复核，提交失败时复核事实随完诊回滚。通过后更新 `Encounter.status=completed` 与 `actualPeriod.end`，不改动队列任务或挂号；病例对外状态与 `Scenario Run` 收口由全量有效处方集合聚合推导（`deriveOutpatientCaseStatusFromPrescriptions`）：诊中发药保持原诊中态不移出医生队列，完诊后仅当全部有效本院处方完成收费发药且无未处理退回与待退款项时收敛至 `completed`（外延与已撤回处方不阻塞完结）。取舍见[门诊完诊策略与病例库决策](../decisions/implemented/feature/2026-08-25-encounter-completion-policy.md)、[门诊西药与中成药多张处方决策](../decisions/implemented/architecture/2026-12-28-outpatient-multi-prescription-and-sign-to-flow.md)与[门诊轻症观察与健康咨询无用药结案路径](../decisions/implemented/architecture/2026-12-28-outpatient-mild-observation-closure.md)。未处理的下游退回处方（无论来自直接接口还是单轨变更集）使 `medication-conclusion-recorded` 不成立，未处理的退回或取消检查使 `required-reports-acknowledged` 不成立，沿用 `ENCOUNTER_COMPLETION_BLOCKED`。医生可在原位仅回填被退回单张处方的药品并重签或独立放弃，迟到退回在已完诊视图只读显示；流程见[下游退回与新组重签](orders-and-pharmacy.md#下游退回与新组重签)。

### 已完诊病例库、业务时间线与受控纠错回跳

`GET /api/his/v1/doctor/completed-cases` 分页检索当前 `Practitioner Role` 负责的已完诊病例（支持按患者、完诊日期闭区间与主次诊断筛选，按 `actualPeriod.end` 降序、病例 ID 升序排列）。详情接口仅组装各 owner 正式事实（问诊、不可变签署文书链、医技申请与报告修订及已阅、诊断确认链、纯复数多张处方／局部撤回／迟到退回或无需用药结论），并按虚拟时间升序生成确定性业务时间线（纳入成功删除医技／处方草稿的 `ActionTrace`，将检查取消与逐张处方撤回作为独立逆向事件输出，前端只读按序渲染；用药演化标签按同批 `batchId` 分组统计，同批并存的多张拆方处方不误报增删替换）。详情按处方逐张标注 `withdrawalSupported`（报告与文书纠错继续按各自对象级别标注）：病历修订与单张未调剂处方撤回须显式回跳至活动病例对应区域，经对象预览、显式确认、最新 expected version 与新幂等键调用原 owner Command（报告更正由具 `administrator` 能力的会话发起），成功后同步失效活动病例与病例库查询。

## 沙盘真人问诊

选例的 AI 或真人设置仅决定问诊初值，真人默认面对面。接诊后，全院沙盒责任医生本人在医患浮窗确认 `doctor.consultation.participate`，提交当前个案、就诊与问诊版本，可切换 AI 患者、面对面或独立设备。浮窗确认切换时丢弃未提交录音尾段。助手私语取得麦克风前暂停诊间采集，结束后由医生手动恢复。面对面回答须核对末条未答问题并确认患者原话，记录为 `patient-in-person`，保留医生身份和时间。切换与回答共用版本门禁，冲突须重读核对。

管理员本人通过 `admin.consultation-mode.set` 按个案 ID 和问诊版本切换模式。切换会递增版本、终止旧仿真尝试并撤销该问诊的旧入口。独立设备模式下仅管理员本人通过 `identity.patient-channel.entry.issue` 签发 roleplay 事项，scopeId 为门诊个案 ID。首次签发返回带一次性片段的 `/p/roleplay` 链接。正式工作区不提供对讲页、操作或事项解析。

真人模式中医生提问返回含 `pending: true` 的回执。手机持独立 Cookie 和页面绑定轮询当前问题，提交时按事项、问题和版本复核，以受限患者通道身份写入 `patient-channel` 轮次。医生端从原问诊窗刷新查看。切回仿真仅对末条未答医生提问发起一次重答。详见[问诊应答互斥决策](../decisions/implemented/feature/2026-12-13-consultation-roleplay.md)。
