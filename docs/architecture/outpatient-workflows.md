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

- **一次性签发与隔离通道**：挂号员及同科分诊护士／门诊医生在挂号回执、挂号记录、分诊台与医生「待首诊」操作栏可调用 `POST /api/his/v1/identity/patient-channel/entries` 为 `awaiting-triage`／`awaiting-doctor` 挂号签发一次性二维码（`/p/previsit#<token>`，就诊日当晚过期，重发或接诊即立即作废旧会话）；患者扫码后经 `POST /api/patient-channel/exchange` 兑换为 `HttpOnly; SameSite=Strict` 会话并立即擦除地址栏令牌。
- **零 PHI 回显、实时排队卡片与轻量化 AI 预问诊引擎**：`/p/*` 由独立包 `apps/patient-h5` 托管并施加严格 `style-src 'self'` 无内联样式 CSP 与 `Referrer-Policy: no-referrer`，仅向手机页下发脱敏科室、初复诊、年龄段、性别上下文以及实时候诊排队卡片（阶段、候诊号、诊室、分诊分级、前方人数、预计候诊分钟数与一级分诊优先态，完全由分诊护士录入的分诊分级与到达时间决定、不支持预问诊自述红旗插队；支持手动刷新、前台 30 秒静默刷新与收起／展开），严禁回显患者姓名、出生日期或院内既往病史；前端以轻量聊天流为核心，支持本人／家属切换、快捷症状胶囊、语音听写与随时提前提交，切后台覆层隐私遮罩但不丢失未提交输入，并由 6 类通用按需组件（`body_atlas` 融合解剖图谱、`scale_slider` 量表滑块、`swatch_select` 性状色卡、`choice_cards` 通俗点选、`timeline_pills` 时程胶囊、`safety_confirm` 用药安全底线）配合适老大字 125% 覆盖全科室与复诊场景，同时保持对一期 `placeholder-v1` 历史会话的向后兼容。
- **Agent 动态出题、专病包与既往史静默联动**：`POST /api/patient-channel/previsit/assist`（支持 `mode: 'turn'` 动态轮次及 `isInterjection: true` 精简 3 字段中途答疑）仅经同源 CSRF、患者通道 Cookie 与 `X-Patient-Page` 访问，复用 ClinMesh `recoverableChatCompletions.completeJson` 与用量账本（`previsit_intake_assist`）。服务端经 `PrevisitClinicalContextPort` 纯数据驱动地读取已启用专病包注册表（`triggers` / `preloadProfile` / `questionnaireItems` / `ruleOutChecklist`，零硬编码专病包 ID）与患者可见既往记录（已完成就诊、FHIR `Condition`/`MedicationRequest` 与可见病史，严格隔离 `synthetic_case_truth`），仅在服务端将脱敏线索与专病必问项注入规划器，并向手机端剥离 `matchedDiseasePacks` 与历史诊断原文；Agent 遵循「对话为主、组件克制（每轮 0～1 个组件、允许纯文字追问、跳过已述部位）」，服务端对输出强制执行 Zod 校验与「禁止疾病诊断／禁止用药建议」安全护栏，未配模型、超时或输出不合规时静默回退至确定性规则引擎并诚实返回 `source: 'rules'`（纯提问不污染病情摘要）。
- **规则引擎耳部追问**：规则引擎按症状路由，耳鸣、听力下降、耳闷、耳痛等耳部描述优先于消化道分支，依次出时间卡（时长与起病方式）、伴随情况多选（含明确否认）与用药安全核对；文本含头晕、眩晕或天旋地转时，恶心、呕吐不单独触发消化道分支。耳部主诉在医生端待补问清单追加侧别（患者未述时）、耳鸣声音性质、听力波动、可能伤耳的用药与既往耳病及听力检查。
- **外院报告与药盒附件安全通道（Zone 2 磁盘存储）**：患者端支持在会话中上传外院报告／化验单／PDF 与药盒／处方照片（`lab-report`、`medication-box`、`other`；显式拒绝 `symptom-photo` 患处／皮疹照片，单文件 ≤5MB、单次最多 6 份）；图片在浏览器端先经 Canvas 自动缩放压图并抹除 EXIF 隐私元数据，经 `POST/GET/DELETE /api/patient-channel/previsit/attachments` 由服务端魔数校验（JPG/PNG/WebP/PDF）后落盘至运行时目录 `previsit-attachments/`（像素与原件绝不进入 SQLite、Git、审计日志或模型输入），下载响应强制 `X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store` 与 `CSP: default-src 'none'; sandbox`。
- **接诊绑定与医生端默认展开小结**：全链路不启用预问诊红旗熔断或红旗插队排序，挂号／分诊／医生候诊列表仅展示中性预问诊状态徽章，排队顺序严格遵循分诊分级与到达时间；医生点击「开始首诊」时同事务将预问诊会话绑定至病例并锁死患者端写入，接诊后经 `GET /api/his/v1/doctor/cases/:caseId/previsit` 与 `GET /api/his/v1/doctor/cases/:caseId/previsit/attachments/:attachmentId` 默认展开展示可折叠「诊前预问诊小结（待核实）」（推荐接诊开场白、诊前小结、已协同专病包、AI 专项核对记录、结构化分栏卡片、待补问清单及外院资料附件预览）。
- **七项白名单草稿导入**：医生一键导入仅作用于患者自述白名单 7 项（主诉、现病史、既往史、过敏史、家族史、月经史、孕产史），绝不修改体格检查、辅助检查、评估、处置与随访 5 项；未问项不脑补阴性症状（仅患者显式勾选「以上都没有」「无已知药物过敏」或「无上述慢病」才写明否认），自动跳过医生已手改或已保存草稿字段，统一标注「患者诊前自述」并支持一键撤回，仍由医生当面核实签署生效。现场建档病例没有独立问诊记录，只有两栏「首诊记录」，导入时把白名单各项按「主诉：…」「过敏史：…」合并写入首诊表单的现病史（现病史已有内容则整体跳过），由医生补写首诊评估后保存草稿。设计取舍见[二维码预问诊外壳决策](../decisions/implemented/architecture/2026-12-14-previsit-qr-shell.md)与[可视化预问诊引擎与受控 AI 注入决策](../decisions/implemented/architecture/2026-12-15-previsit-visual-ai-intake.md)。
