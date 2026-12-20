# 门诊业务流程

本文定义现场普通门诊从患者物化、挂号分诊、受控自由问诊（含语音听写与朗读）、12 字段结构化病历签署、诊断确认到七项完诊门禁与已完诊病例时间线的状态机和恢复边界。门诊处方与药房交接见[处方、医嘱与药事](orders-and-pharmacy.md)，医技申请、预付费门禁与报告已阅见[检验、检查与报告](examinations-and-reports.md)，收费与医保见[收费、结算与医保](billing-and-insurance.md)，专病算子与事中质控见[临床决策支持与质控](clinical-decision-support.md)。

## 现场挂号与患者来源物化

### 普通现场挂号与资源边界

```text
管理员生成 Synthetic Case + 选定 Patient Persona
  -> 挂号员选择待挂号病例与科室/号别/诊室 -> Registration + Encounter + Account + 挂号 ChargeItem + Consultation (awaiting-triage)
  -> 分诊录入体征 Observation + Queue Task ready (awaiting-doctor) -> 负责医生接诊绑定责任
  -> 受控问诊 + 12 字段首版病历整理与正式电子签名 -> 确认主次诊断 Condition
  -> 独立医技申请收齐放行与报告已阅 + 本院/外延处方或无需用药结论 + 可选签后病历修订草稿与线性 Composition 修订签名
  -> 七项完诊门禁与事中质控通过 -> Encounter completed -> 药房发药与取消检查退款收敛 -> Scenario Run completed
```

ClinMesh 实现现场普通门诊闭环，同一个 `Encounter` 贯穿挂号、分诊、首诊、医技检查与当日复诊，不为结果回报新建 `Encounter`；预约（`Appointment`）、号源时段（`Slot`）、急诊、退号与取消就诊不属于现场普通挂号状态机，不能从现场挂号状态反推其语义。

`Registration` 是持久领域事实。管理员生成 `Synthetic Case` 并选定 `Patient Persona` 后，挂号员从待挂号列表选择病例与挂号目录项，经 `registration.synthetic-case.start` 共享物化内核在同一事务内原子创建或关联 `Patient`、`Registration`、`Encounter`、`Queue Task`、`Account`、挂号 `ChargeItem`、`Consultation` 与 `Case materialization`，将病例置为 `awaiting-triage` 并移出待挂号列表、进入挂号记录与分诊队列。多挂号员以不同幂等键并发提交同一病例时仅一个 revision 条件更新成功，失败方收到受控冲突并刷新队列；管理员仍可直接启动 ready 病例。临时患者建档仅创建普通 HIS `Patient Identity`（院内患者号归属 `Patient`，门诊号归属 `Encounter.identifier`），不推导 `Synthetic Case`、`Case Truth` 或 `Patient Persona`。取舍见[挂号编号与完整性决策](../decisions/implemented/architecture/2026-10-20-registration-numbering-integrity.md)。

### 院后复诊来源冻结与本院住院摘要白名单

院后门诊复诊通过挂号页患者检索复用同一 `Patient Identity`，创建新的 `Registration`、`Encounter` 与独立 `Consultation`。当该患者在当前 `Workspace/Epoch` 具有唯一有效的 `Synthetic Case materialization` 时，挂号事务将来源冻结写入 `outpatient_case_source`，外部可见既往史、`Patient Persona` 与 `clinical_request_source` 均沿此冻结引用读取；后续新增病例物化不改变已开始复诊的来源，多义来源不自动选择。原病例、`Profile Revision`、`Case Truth` 与 `Persona Revision` 不复制或覆盖，Epoch reset 后按新 Epoch 的物化事实重新绑定。

当前门诊责任医生的 `local-completed` 历史按临床日期混排本人经治的门诊完诊记录与同患者已出院住院摘要；纳入混排的住院记录必须同时满足当前 `Workspace/Epoch`、同一 `Patient`、行政状态 `departed | cleared` 且 `Encounter` 为 `discharged | completed`。住院摘要严格实行白名单投影：仅含入出院时间、最新正式住院诊断、已完成手术及可用冠脉造影结论、正式药物医嘱（保留停嘱状态供历史用药判断，不作为当前处方）以及已签发检验检查结论与结果；未出院记录、其他患者、其他 Epoch、影像／切片素材标识与 `Case Truth` 不进入摘要。原 `/doctor/completed-cases` 病例库保持独立；医生从病例页「本院既往诊疗」展开列表与详情，诊疗建议将该摘要列为必读证据并按单包 12 KiB 的 UTF-8 字节预算无损打包。取舍见[门诊工作流拆分与院后复诊决策](../decisions/implemented/architecture/2026-11-12-outpatient-workflow-domain-split.md)。

## 受控自由问诊与回答恢复

### 对话聚合与隐藏诊断泄漏出口检查

`Consultation` 是病例级领域聚合，`Consultation Record` 按 append-only 保存对话轮次。`Synthetic Case` 启动时绑定 `Persona Revision` 并追加患者开场白；首次医生发言可同时开始首诊并绑定负责 `Practitioner Role`。每轮保存说话方、内容类型、来源（预留 `asr-import` 与 `external-sync`，当前无外部导入接口）、虚拟业务时间、参与 Actor 与患者档案修订。

患者对话模型的输入仅限固定档案、最近 40 个对话轮次、可见既往史、分诊体验、正式 `Specimen` 的类型与采集时间以及已签发检验报告（放射仅提供检查名称与时间而不含所见或印象，病理仅提供“会诊已受理”）。`Case Truth` 仅由档案生成器与独立泄漏出口检查读取，绝不进入回答模型上下文。出口检查规范化诊断术语修饰尾缀、数字写法与常见简称：命中本次隐藏诊断术语时重新生成一次，再命中则替换为安全患者应答落库；档案中既往已知诊断允许正常陈述。边界见[患者档案对话决策](../decisions/implemented/architecture/2026-09-16-patient-persona-dialogue.md)与[已知既往诊断边界决策](../decisions/implemented/bug-fix/2026-10-06-persona-known-diagnosis-boundary.md)。

### 待答互斥、请求复用与未知结果恢复

未回答的医生发言阻止追加下一条医生发言，但病历、医技、诊断与处方模块保持可用。检验报告签发或更正时追加引用固定 `DiagnosticReport` 版本的报告卡片，卡片不充当文本回答，也不阻断在途生成。每次回答尝试共享自开始起的 30 秒期限，失败或结果未知时保留已落库医生发言。

回答执行按受信 `Workspace/Epoch` 与待答医生轮次协调：`ask`、同键重发及重叠补答共同复用单次生成，各自独立校验授权、输入冲突并保存自身回执。在途回执状态为 `executing` 并含已存发言；相同幂等键回放已终止意图时直接返回原回答或原失败／未知终态（含档案缺失 `404` 与档案过期 `409`），绝不重新推理。

`consultation.replyAttempt` 返回医生轮次、起止时间、`executing`/`blocked`/`succeeded`/`failed`/`unknown` 状态与安全错误码。控制或用量账本阻断返回 `409 MODEL_CONTROL_BLOCKED` 并保留问题，恢复后仅在原期限内且授权与病例有效时接续。刷新或新 retry key 在原尝试仍活动时加入等待，不切模型或延长期限；原尝试终止且问题仍待答时，须由医生以新幂等键发起明确补答意图才使用当前模型开启新尝试，不重复提交问题。HTTP 断连不取消已接受生成；runtime 关闭主动取消并等待收束，重启将已派发未确认的执行标为 `unknown`（`AI_TIMEOUT` / `CONSULTATION_REPLY_UNKNOWN`）且不自动补答，仅明确未派发的有效待办在原期限内恢复。复诊延续同一对话，完诊只读；Epoch reset 重放允许措辞变化（见[确定性与故障注入](simulation.md#104-确定性与故障注入)、[模型执行恢复](storage.md#模型执行恢复)与[模型请求控制与恢复决策](../decisions/implemented/architecture/2026-10-21-model-request-control-recovery.md)）。

## 十二字段结构化病历、专科病史策略与不可变签署修订

<a id="页头主诉投影与病历完备性质控"></a>

### 十二字段来源边界与页头主诉投影

门诊结构化病历覆盖主诉、现病史、既往史、月经史、孕产史、家族史、过敏史、体格检查、辅助检查、评估、处置与随访十二字段，由医生在工作台直接录入或在内置 `Clinician Assistant` 起草并经人工核对后保存。患者自述居家测量或外院结论应注明自述来源，不升格为本院客观检查；月经、孕产、家族与过敏事实分别归类，严禁依年龄、性别或婚姻推定阴性病史。

医生工作台页头主诉投影当前病例工作稿：未保存修改立即标记“未保存”，清空保持未记录而不回退分诊；刷新优先读已存草稿，无医生文书时才沿用分诊初记，签署后固定展示最高修订号的不可变文书；分诊原文与体征独立保留。

### 专科动态病史策略与不可变文书签署修订

`clinical_document_draft` 以 `expectedDraftVersion` 与 `Encounter` expected version 做 CAS 更新；十二字段每项上限 4,000 字，留空表示未记录（不自动补阴性／未孕或创建 `AllergyIntolerance`），正式签署校验核心六项完整性与动态专科病史策略 `outpatient-history-v2`（通过 `clinicalHistory` 返回）：男性及未满 10 周岁女童默认收起（不隐藏已有内容），10 至不足 12 周岁可填；满 12 周岁（按挂号就诊日计）女性在 `GYN`、`OB`、`OBGYN`、`REPRO`、`BREAST` 专科且明确为临床初诊时，`menstrualHistory` 与 `obstetricHistory` 在签署预览、提交与修订中必填（缺失返回 `WORKFLOW_CONFLICT` / `CLINICAL_HISTORY_REQUIRED`）；普通门诊、专科随访及分类未知时可填并提示核实而不阻断。负责医生仅可在首次签署前通过 `PUT /api/his/v1/encounters/:encounterId/clinical-document/visit-kind`（不入 Agent Catalog）选定初诊／随访并附依据，写入专用 `Encounter.type` coding 并使旧预览失效；挂号费别与流程步骤不得推定临床初复诊，两项病史也不跨次自动复制。取舍见[动态病史要求决策](../decisions/implemented/feature/2026-11-09-contextual-clinical-history.md)。

签署预览固定 Actor 上下文、`Encounter` 版本、草稿正文与版本及问诊／来源快照；正式提交重验依赖与 token，原子创建带稳定章节编码的不可变 FHIR R5 `Composition`、首 `entry` 为该 `Composition` 的自包含 `document Bundle` 与 `Provenance`，不直接完成 `Encounter`。每个病例仅允许一个根文书，`signed_clinical_document` 维护仅接受最新 `Composition` 的线性替代修订链，历史原件永久可读。

现代 `Consultation` 门诊病例将“已签署首版根文书”与“已正式记录非排除主诊断”作为正式开单与确认用药结论的基础前置门禁（门诊工作台主区按 `病历记录 -> 诊断 -> 检验检查 -> 处方` 排列，诊室实时问诊默认收起于底部操作栏居中位置与完诊按钮同行，并可展开为非模态可拖拽悬浮窗）：未签署首版病历时先返回 `409 CLINICAL_DOCUMENT_UNSIGNED`，已签署首版病历但尚无有效已确认主诊断时返回 `409 DIAGNOSIS_UNCONFIRMED`，统一约束四类医技申请签发、处方签发、无需用药结论确认及工作台待办集中确认（草稿保存删除与专病医嘱组套预填在门禁前保持开放；无 `Consultation` 聚合的首期兼容门诊路径与住院医技不受影响）。首版根文书签署后，只要 `Encounter` 仍处于 `in-progress`，主接诊责任医生仍可经 `encounter.clinical-document.draft.set` 保存签后病历修订草稿（含插入放射／病理报告摘要），并在补充辅助检查、评估、处置或随访后经 `clinical-document.revise` 签署线性替代修订并同步草稿基线。取舍见[门诊首版病历签署与诊断前置开单门禁决策](../decisions/implemented/architecture/2026-11-23-outpatient-initial-document-signing-order-gate.md)。

## 门诊诊断草稿与线性确认修订

门诊诊断基于版本化 `diagnosis_catalog` 受控 ICD-10 条目在 `diagnosis_state` 保存 1–8 条诊断、主次角色与可选备注，以 `Encounter` expected version 与单调 `expectedDraftVersion` 做 CAS；保存草稿不创建 `Condition`，提交空 `entries` 显式丢弃草稿并递增版本而不改动已确认诊断。目录弹窗支持连续加入最多 8 项并维护唯一主诊断，与 Agent 建议共用待办清单（含 Agent 项时额外核验准备代次与资料指纹，见[准备临床确认决策](../decisions/implemented/architecture/2026-10-18-prepared-clinical-confirmation.md)）；确认发送前冻结载荷与幂等键，未知结果先查医生 Session 原回执，确定冲突时释放冻结并保留整组草稿（见[连续办理私稿与逐项原回执恢复](clinical-workflows.md#连续办理私稿与逐项原回执恢复)与[浏览器未提交私稿](storage.md#浏览器未提交私稿)）。

正式记录要求恰有一个非排除主诊断，在同一事务创建 `encounter-diagnosis` 类别的 FHIR R5 `Condition`、更新 `Encounter.diagnosis.use`、写入 `Provenance`、清空草稿并追加线性 `diagnosis_confirmation`。单条诊断的 `verificationStatus` 独立于主次角色：`unconfirmed` 为疑似／待查、`provisional` 为初步诊断、`confirmed` 为确诊、`refuted` 为已排除。新工作台输入默认为初步诊断，草稿与确认输入必须显式携带状态，正式记录不自动提升核实状态。开发数据通过重置更新，不提供缺字段记录的回填或兼容转换。

现代门诊在首版病历签署后，可从已正式记录的非排除主诊断继续申请检验检查；处方签发与完诊要求当前主诊断为 `confirmed`；无需用药结论保持已记录非排除工作主诊断的门禁，处方适应症仅使用当前 `confirmed` 条目。疑似和初步判断可继续记录和修订，但不能通过把“整组已记录”当作“主诊断已确诊”绕过门禁；已排除条目只保留其正式记录与历史语义，不作为有效主诊断或用药依据。

当前诊断列表直接展示全组条目，在诊断类型旁独立显示诊断状态，不提供当前组的名称搜索或主次筛选；疾病目录检索仍用于添加诊断。修改历史入口在只读和修订中均可用，展示每轮版本、时间、确认人员、完整条目以及新增、删除、角色、状态和备注差异。病例详情 `diagnosis.history` 与已完诊详情 `diagnosisHistory` 复用既有确认链；历史从确认时快照还原，而非读取被后续修订标为 `entered-in-error` 的最新 `Condition` 状态。已完诊时间线按事件引用的确认版本展示对应摘要。取舍见[诊断核实状态与修订历史决策](../decisions/implemented/feature/2026-12-10-diagnosis-verification-history.md)。

## 主接诊责任、完诊门禁与已完诊病例时间线

### 主接诊责任与七项完诊门禁

一个普通门诊 `Encounter` 同时只能有一名主接诊医生，由 `outpatient_case_responsibility` 按 `Workspace`、`Epoch` 与病例唯一记录首次分配的 `Practitioner Role` 与虚拟时间。无责任人的 `awaiting-doctor` 病例须先由接诊 Command 分配责任才开放临床写入，他人抢占接管返回权限冲突，完诊后纠错同样校验该持久责任。

`GET /api/his/v1/encounters/{id}/completion` 返回主诊断已确诊、结构化病历已签署、必要报告已阅（全部未取消医技申请须处于最新报告 `acknowledged`，无申请直接成立）、用药结论已记录（未撤回本院／外延处方或正式无需用药结论）、无未处理草稿（诊断、医技或处方草稿均已清空或确认，且已签根文书后的 `clinical_document_draft` 与最新已签 `Composition` 正文无未提交修订差异，否则以 `target = 'clinical-document'` 阻塞）、处置完整与随访完整七项稳定编码。`encounter.complete` 在 `BEGIN IMMEDIATE` 事务内忽略历史预览，重算七项门禁与急性胸痛完诊事中质控（见[临床决策支持与质控](clinical-decision-support.md#四大责任关口与红线警示双层规则)）并核对 `Encounter` expected version；任一缺失返回 `ENCOUNTER_COMPLETION_BLOCKED`，通过后仅更新 `Encounter.status=completed` 与 `actualPeriod.end`，不改动队列任务、挂号、收费、发药或 `Scenario Run`。取舍见[门诊完诊策略与病例库决策](../decisions/implemented/feature/2026-08-25-encounter-completion-policy.md)。

### 已完诊病例库、业务时间线与受控纠错回跳

`GET /api/his/v1/doctor/completed-cases` 分页检索当前 `Practitioner Role` 负责的已完诊病例（支持按患者、完诊日期闭区间与主次诊断筛选，按 `actualPeriod.end` 降序、病例 ID 升序排列）。详情接口仅组装各 owner 正式事实（问诊、不可变签署文书链、医技申请与报告修订及已阅、诊断确认链、处方／撤回或无需用药结论），并按虚拟时间升序生成确定性业务时间线（纳入成功删除医技／处方草稿的 `ActionTrace`，将检查取消与处方撤回作为独立逆向事件输出，前端只读按序渲染）。详情标注 `correctionSupported` 与 `withdrawalSupported`：病历修订与未调剂处方撤回须显式回跳至活动病例对应区域，经对象预览、显式确认、最新 expected version 与新幂等键调用原 owner Command（报告更正由具 `administrator` 能力的会话发起），成功后同步失效活动病例与病例库查询。

## 诊前二维码预问诊外壳与七项白名单导入

- **全屏聊天监控** 管理员可在「全部」或「预问诊」查看当前 Workspace 和 Epoch 内的扫码预问诊与有效的免挂号试诊，门诊医生仅可读本科室权限范围内本人负责且已绑定的病例。签发二维码不授予查看权。问答按整轮结果刷新，调用详情通过[只读上下文窗口](../decisions/implemented/architecture/2026-12-19-previsit-chat.md)按需加载。规则作答无模型调用，未采集的历史上下文不追溯生成。
- **一次性签发与隔离通道**：挂号员及同科分诊护士／门诊医生在挂号回执、挂号记录、分诊台与医生「待首诊」操作栏可调用 `POST /api/his/v1/identity/patient-channel/entries` 为 `awaiting-triage`／`awaiting-doctor` 挂号签发一次性二维码（`/p/previsit#<token>`，就诊日当晚过期，重发或接诊即立即作废旧会话）；患者扫码后经 `POST /api/patient-channel/exchange` 兑换为 `HttpOnly; SameSite=Strict` 会话并立即擦除地址栏令牌。
- **零 PHI 回显、实时排队卡片与轻量化 AI 预问诊引擎**：`/p/*` 由独立包 `apps/patient-h5` 托管并施加严格 `style-src 'self'` 无内联样式 CSP 与 `Referrer-Policy: no-referrer`，仅向手机页下发脱敏科室、初复诊、年龄段、性别上下文以及实时候诊排队卡片（阶段、候诊号、诊室、分诊分级、前方人数、预计候诊分钟数与一级分诊优先态，完全由分诊护士录入的分诊分级与到达时间决定、不支持预问诊自述红旗插队；支持手动刷新、前台 30 秒静默刷新与收起／展开），严禁回显患者姓名、出生日期或院内既往病史；手机页进入后直达诊前助手对话页，顶栏保留科室标签、适老大字、「先提交」与自动朗读开关，试诊页也使用同一排控件。顶栏下沿用连续细进度条显示预问诊进度，屏幕阅读器可读取当前阶段。
- **填写人与主诉**：填写人尚未确认时，诊前助手在聊天中先问一次本人填写或家属代填。可点选或直接回复，确认后开放主诉、附件与提前提交。填写人通过 `respondent` 传递，不进入病情自述，也不占用追问轮次。修改已提交内容时沿用已确认的填写人。追问优先提供可点选答案。Agent 自主选择问诊工具。纯文字回答保留自由输入，服务端依据所选工具生成控件。开放问题保留自由输入，患者也可跳过选项直接回答，支持语音听写、自由输入与切后台覆层隐私遮罩（不丢失未提交输入），并向后兼容 `choice_cards`、`body_atlas`、`scale_slider`、`swatch_select`、`timeline_pills`、`safety_confirm` 与一期 `placeholder-v1` 历史会话。
- **预问诊通用 Skills** 服务端按初复诊、主诉、结构化字段、插话及附件状态组合通用问诊、患者沟通、主诉澄清、症状分析、病史、用药安全、插话答疑、复诊、附件核对、收尾和医生交接策略。Agent 按需调用读取工具，取得脱敏患者与就诊背景、专病素材、已采集字段和待核对字段。待核对字段指尚未填写的结构化项，患者原话可能已有回答，不要求逐项问完。
- **耳鼻喉与心内科** 预问诊根据患者本次自述加载 `ent-intake` 或 `cardiology-intake`。患者已明确点选耳部或胸部主诉时直接追问症状细节。仅自由描述与挂号或分诊线索不一致时先确认本次就诊重点，患者选择「两者都有」时同时加载两科策略。耳部核对侧别、起病、声音及听力变化，心内科区分病程与单次发作时长并核对诱因和缓解方式。策略不改变实际挂号科室或分诊顺序。
- **患者事实** Agent 调用 `record_facts` 标注本轮意图、原话证据、肯定或否认、未知和更正目标。服务端按会话验证原话并合并事实，核对卡按原字段和极性直接处理。模型遗漏本轮事实时保留明确的选择和自述。明确回答的过敏史、既往慢病与用药同步到患者确认草稿，单项否认不扩大为整类否认。主动结束只进入核对页，仍需患者提交。离线或旧格式回复使用规则提取，记录症状、明确否认、用药、过敏和家族史，保留脱敏引文、填写人和来源轮次。回答冲突时先核实，纠正后沿用新值，前一轮快照保留原值。纯提问保留原卡片，混合提问中的自述单独采集。附件摘录、院内病史和模型推断不直接成为自述。事实用于追问与监控，仍须医生核实，不自动写入正式病历。
- **逐轮监控** 预问诊聊天的「本轮工具与 Skills」展示选用的策略、读取工具、作答方式及字段状态。上下文窗口将最终结果绑定到最后一次调用。图片轮次不保留模型快照，旧记录缺少工具信息时不追溯生成。工具不持有患者身份凭据，提交、医生核实及导入遵循原有授权与版本校验。
- **患者端流式回复**：患者页在普通追问和中途答疑时向 `POST /api/patient-channel/previsit/assist` 发送 `Accept: text/event-stream`，继续使用原有的患者会话、页面绑定与同源校验。原生工具调用、参数和工具结果仅在服务端流转。基础状态随当轮消息直接提供，专病参考素材由 `get_disease_pack` 按需读取，普通文本轮次启用短时 Prompt Cache 并关闭隐藏思考。选定作答工具后，服务端在关闭工具的最终模型请求中校验非结构化前缀后按增量累计发送 `preview`，每段预览必须是最终文字的前缀。发送预览后如有中断或文字不一致，返回错误并允许患者重试，禁止用另一段回复覆盖。未选择作答工具的草稿不展示，服务端在剩余轮次内请 Agent 补选一次。Agent 根据工具返回的主题和选项组织自然回复。只有 `final` 确认本轮文字、卡片与事实。未请求事件流的客户端仍收到 JSON，未提供增量的模型只产生最终回复。取舍见[预问诊流式回复决策](../decisions/implemented/architecture/2026-12-18-previsit-streaming.md)。
- **Agent 动态出题、专病包与既往史静默联动**：`POST /api/patient-channel/previsit/assist`（支持 `mode: 'turn'` 动态轮次及 `isInterjection: true` 中途答疑）仅经同源 CSRF、患者通道 Cookie 与 `X-Patient-Page` 访问。预问诊推理路由统一接入 ClinMesh `ClinMeshProviderRegistry`（跟随工作台主临床助手模型配置：BYOK OpenAI-compatible / Anthropic / Gemini、宿主机只读发现的 `~/.pi` / `~/.claude` / `~/.codex` 本地 CLI 或服务端 `.env` 默认配置），签发二维码时（`POST /api/his/v1/identity/patient-channel/entries`）将活跃配置绑定至当前预问诊会话并按会话有效期清理，且在设置页保存或助手模型选择器切换时经 `POST /api/agents/providers/active` 同步工作区模型并[加密保存绑定](../guides/deployment.md#预问诊图片识别)（密钥不进入 SQLite、日志或患者端）；显式开启 Mock 模式时预问诊干净切回确定性规则引擎（`source: 'rules'`），同时兼容已有 `recoverableChatCompletions` 后备链路与 `previsit_intake_assist` 用量账本。服务端经 `PrevisitClinicalContextPort` 纯数据驱动地读取已启用专病包注册表（`triggers` / `preloadProfile` / `questionnaireItems` / `ruleOutChecklist`，零硬编码专病包 ID）、预问诊采集包与患者可见既往记录（已完成就诊、FHIR `Condition`/`MedicationRequest` 与可见病史，严格隔离 `synthetic_case_truth`），将专病问题作为可选素材提供给模型。手机端只展示问答正文和作答组件，隐藏问诊重点和气泡头像。普通追问每轮一个问题。工作台和服务端模型使用原生工具协议，每个患者请求最多 6 次模型调用和 12 次工具调用，使用同一模型绑定，逐次计量。Agent 可查资料、记录本轮事实、选择选项或交互控件、核对冲突、保留当前问题或结束采集。工具不接受患者标识、任意地址或提交操作。收尾只进入患者核对页。仅支持 JSON 的注入适配器保留原结构化接口。未配模型、Mock 或首次预览前推理失败时可使用规则引擎，响应标记 `source: 'rules'`。
- **规则引擎多轮细分追问**：规则引擎按症状路由（含代谢专病、复诊、高血压／血脂、胸痛、腹痛消化、发热呼吸、头晕心慌、耳部及局部肌骨／全科），以「承接安抚 + 生活化回忆举例 + 灵活作答与拍照/进度引导」串联 5～7 轮问答（胸痛未定位首轮使用 `body_atlas` 正面人体图，其余均用超紧凑单选直发）逐项补齐部位或侧别、起病方式与病程、性质与诱发缓解规律、伴随症状与关键鉴别阴性、诊前用药、既往慢病史及药物过敏史（严禁脑补未作答阴性项）。耳鸣、听力下降、耳闷、耳痛等耳部描述优先于消化道分支，按需依次追问患耳侧别（患者未述时）、起病与病程、声音与波动特征、伴随与睡眠情绪诱因、诊前及耳病史、既往慢病与药物过敏；文本含头晕、眩晕或天旋地转时，恶心、呕吐不单独触发消化道分支。耳部主诉在医生端待补问清单追加侧别（综合 `freeNote` 与结构化采集记录判重，未述时保留）、耳鸣声音性质、听力波动、可能伤耳的用药与既往耳病及听力检查。
- **时间与收尾核对** 起病时间、起病方式和单次发作时长分别记录。「更早」引导补充时间范围。Agent 按 Skills 指引逐项核对诊前用药、既往病史和过敏史，自主决定收尾时机。规则轮次结束前按缺项补问。患者仍可主动提前提交。
- **诊前小结去重** 患者原话和卡片选择分别记录。普通轮次不再将模型复述累加到补充说明、肯定项或否认项。中途答疑时可收录患者新补充的事实。明确否认只使用患者主动选择的否认项，不把不确定或未问当作否认。
- **连接中断与回溯** 普通追问失败时回到提交前的同一轮，保留卡片选择或恢复可编辑输入。失败的回复不进入对话历史或自述，已处理的附件不随文字重发。听写断网保留已有输入和已收到的片段，患者核对后手动发送。
- **患者端朗读**：患者可单独朗读开场白或正式回复，也可用右上角的开关开启自动朗读，立即播放最近一条医助消息并继续朗读新回复。默认关闭，进入后台后自动关闭。各条消息共享 0.8 到 2 倍语速。朗读时，H5 经 `POST /api/patient-channel/previsit/voice/tts` 提交该条文字，复用下述预问诊语音凭据和 ClinMesh 语音模块的百炼 Sambert 合成服务，播放返回的 WAV。切换消息、开始录音或切入后台会停止朗读。服务不可用时保留文字提示。
- **患者语音听写**：患者页使用已绑定的预问诊会话通过 `GET /api/patient-channel/previsit/voice` 查询服务可用性。当服务端已配置 `.env` 百炼凭据，或工作台在「设置 → 语音交互」保存百炼 BYOK Key 并经签发二维码或 `POST /api/voice/active` 同步（与预问诊模型绑定一致采用服务端独立加密文件 `.previsit-voice.enc` 绑定工作区与有效期会话以跨重启保持，绝不写入 SQLite 数据库／日志，亦不暴露给 `/p/previsit`，且患者通道 WS 帧仍拒绝客户端传入凭据）且浏览器支持麦克风与 Web Audio 时，患者点击麦克风可切换为微信式「按住 说话」语音面板（长按说话、松开结束、上滑取消，并可随时点键盘图标切回文字输入），实时在本地重采样为 16 kHz 单声道 PCM（优先 AudioWorklet 并支持 ScriptProcessorNode 兜底）经同路径 WebSocket 发送至 ClinMesh（显式协商 `cm-previsit-v1` 子协议），复用语音模块的 Paraformer（支持环境变量代理 `CONNECT` 隧道）与限流并实时展示中间转写字幕；识别出文字后自动切回输入框展示，由患者核对后手动发送，绝不自动提交。页面切至后台会停止录音。服务未配置时沿用浏览器 Web Speech（同步支持「按住 说话」与明确权限/网络提示），浏览器不支持时仍可打字。
- **预问诊采集包**：成人耳聋耳鸣的中西医结合问诊线索通过现有专病上下文提供给通用预问诊模型。采集包只提供问题素材，模型结合患者已经回答的内容决定是否追问、采用文字还是卡片及何时收尾。模型不可用或回复未通过校验时沿用原有规则。采集包名称不写入患者自述，不启用医生端规则。
- **外院报告与药盒附件安全通道（Zone 2 磁盘存储）**：患者端支持在会话中上传外院报告／化验单／PDF 与药盒照片（`lab-report`、`medication-box`，兼容历史 `other`；显式拒绝 `symptom-photo` 患处／皮疹照片，单文件 ≤5MB、单次最多 6 份）；尺寸合规且无附加元数据的纯图像 PNG 可保留原始字节，其他图片在浏览器端先经 Canvas 自动缩放压图并抹除 EXIF 隐私元数据，经 `POST/GET/DELETE /api/patient-channel/previsit/attachments` 由服务端魔数校验（JPG/PNG/WebP/PDF）后落盘至运行时目录 `previsit-attachments/`（原件不进入 SQLite、Git、日志或模型输入），下载响应强制 `X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store` 与 `CSP: default-src 'none'; sandbox`。
- **单张图片识别** 按[预问诊图片识别边界](../DATA.md#预问诊图片识别)默认关闭，管理员通过[部署配置](../guides/deployment.md#预问诊图片识别)启用后，报告、药盒图片按类别与格式识别，无需登记文件摘要。读取预问诊、上传或删除附件的响应头 `X-Previsit-Vision-Ids` 列出允许识别的附件 ID（逗号分隔，空集为 `none`）。患者端据此逐张标明识别范围，按需加载预览。预览失败不影响发送。旧服务缺少该响应头时沿用预览响应中的许可。患者端通过「拍照」或「从相册上传」添加报告或药盒图片，无需选择图片类型。每张图片在一次识别请求中分类并摘录，类别不明时提示重新拍摄或手动补充。PDF 报告单独上传，仅供医生查看。旧会话的其他附件仍可查阅，不随新消息重新发送。患者点击「发送」或按回车，可不输入文字，标记为「AI 识别」的图片逐张调用 `POST /api/patient-channel/previsit/attachments/recognize`。患者可在有效会话中点击已发附件旁的「重新识别」，只对该附件再次请求，无需重新上传。服务端校验会话、版本、附件类别及格式，发出请求前和返回结果前复核会话及版本。对话与图片识别在每次请求时共用同一模型选择逻辑，工作台显式切换后两者均跟随，具体优先级见[部署配置](../guides/deployment.md#预问诊图片识别)。单次请求经 Photon 重编码清理元数据、关闭重试，提取报告项目、结果、单位、参考值与原单标记，或药名与可见规格（药名清晰但规格缺失时标注「规格待核对」），使用 `previsit_intake_assist` 用量账本。识别输出上限为 2048 tokens。未连接模型、回复截断、服务失败及未得到可靠摘录分别提示，均保留原附件。本轮识别成功的摘录直接显示，方便核对，合并为一次 `imageExcerpts` 随问诊请求发送。提示词引导模型结合主诉判断相关性，相关时确认收件、整理自述并按需追问，关联较低或不明确时仅确认会整理供医生查看。图文同发时兼顾文字。摘录不直接写入患者自述，也不进入后续轮次的输入记录。含摘录的轮次记录问答，省略调用快照。
- **检验检查报告卡片** 识别成功后，患者端直接展示「检验报告摘录」或「检查报告摘录」卡片，默认显示小结并优先列出重点项，可切换全部、展开明细和核对原图。最多展示 24 项，包括数值、参考范围、状态和简短说明。药盒识别成功后也直接展示摘要卡片，逐项显示药名及包装规格，支持核对原图。识别失败保留原件与单张重试入口。
- **接诊绑定与医生端默认展开小结**：全链路不启用预问诊红旗熔断或红旗插队排序，挂号／分诊／医生候诊列表仅展示中性预问诊状态徽章，排队顺序严格遵循分诊分级与到达时间；医生点击「开始首诊」时同事务将预问诊会话绑定至病例并锁死患者端写入，接诊后经 `GET /api/his/v1/doctor/cases/:caseId/previsit` 与 `GET /api/his/v1/doctor/cases/:caseId/previsit/attachments/:attachmentId` 默认展开展示可折叠「诊前预问诊小结（待核实）」（推荐接诊开场白、诊前小结、已协同专病包、AI 专项核对记录、结构化分栏卡片、待补问清单及外院资料附件预览）。
- **七项白名单草稿弹窗导入**：小结卡片不保留常驻「一键导入」按钮；接诊后在未签署且存在可导入白名单字段的病例上识别到当前患者有预问诊信息时，自动弹出确认弹窗预览待导入字段并询问医生是否导入（「确认导入病历草稿」／「暂不导入」，同一病例会话处理后不再重复弹出）。确认导入仅作用于患者自述白名单 7 项（主诉、现病史、既往史、过敏史、家族史、月经史、孕产史），绝不修改体格检查、辅助检查、评估、处置与随访 5 项；未问项不脑补阴性症状（仅患者显式勾选「以上都没有」「无已知药物过敏」或「无上述慢病」才写明否认），自动跳过医生已手改或已保存草稿字段，统一标注「患者诊前自述」并支持在小结卡片点击「撤回导入」，仍由医生当面核实签署生效。现场建档病例没有独立问诊记录，只有两栏「首诊记录」，导入时把白名单各项按「主诉：…」「过敏史：…」合并写入首诊表单的现病史（现病史已有内容则整体跳过），由医生补写首诊评估后保存草稿。设计取舍见[二维码预问诊外壳决策](../decisions/implemented/architecture/2026-12-14-previsit-qr-shell.md)与[可视化预问诊引擎与受控 AI 注入决策](../decisions/implemented/architecture/2026-12-15-previsit-visual-ai-intake.md)。
