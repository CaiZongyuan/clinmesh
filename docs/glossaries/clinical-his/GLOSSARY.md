# 医院业务域（Clinical HIS）

本上下文定义中国公立医院的纯临床与院务业务语言，涵盖人员岗位、业务动作与策略、患者就诊、医技检查、处方医嘱、收费医保与库存。本词汇表不描述技术框架、持久化方案或仿真实现。

## 组织与岗位

**Practitioner**:
医院中的一名工作人员。**Practitioner** 独立于系统登录账户，也不自行表达其岗位、地点或业务权限。
_Avoid_: User Account, login identity, role

**Practitioner Role**:
**Practitioner** 在特定组织、地点和职责下的一项岗位分配。同一 **Practitioner** 可以拥有多项 **Practitioner Role**。
_Avoid_: Account role, permission

**Duty Roster Entry**:
指定 **Practitioner Role** 在一段左闭右开时间窗内覆盖某科室的值班或备班安排。值班提供该科室纵向照护单元池的读取与认领，备班仅作为升级候选并在接手具体事项后承担责任；交班或撤销结束临时覆盖，不改变原岗位归属。
_Avoid_: Permanent role binding, inpatient ward coverage, automatic clinical responsibility

## 业务动作与策略

**Business Action**:
领域层对医院业务行为的统一抽象，涵盖只读临床／院务查询与变更业务事实的写操作，受 **Authorization Policy**、对象状态与领域不变量约束。
_Avoid_: Endpoint, RPC, CRUD

**Automation**:
事件驱动的跨对象自动联动规则，在特定业务事实满足触发条件时自动派生后续状态推进、计费联动或风险提醒。
_Avoid_: Scenario, workflow

**Authorization Policy**:
结合 **Practitioner Role**、院区与业务隔离上下文、主接诊责任、资源归属与当前业务状态共同界定 **Business Action** 准入条件的完整授权策略。
_Avoid_: Role check, static ACL, UI guard

## 患者与就诊

**Patient Identity**:
表示同一个自然人的稳定身份及其患者级标识。
_Avoid_: Visit number, inpatient number, medical record number

**Appointment**:
患者与医疗服务在未来时间上的预约承诺。
_Avoid_: Registration, queue ticket, Encounter

**Registration**:
医院接受患者进入某次门诊或住院流程的业务事实，可来自预约、现场、加号或急诊入口。
_Avoid_: Appointment, check-in

**Previsit Task**:
预问诊任务，围绕一次就诊收集患者或代述人的叙述、疑问与资料，可由挂号触发。
_Avoid_: Registration, Appointment

**Previsit Handoff**:
预问诊交接包，保存患者交给医生时的原话、对应版本的就诊事实和待核对事项。接诊时自动交出的内容标明患者未核对。
_Avoid_: 已签署病历

**Encounter**:
患者与医院发生的一次实际或计划中的诊疗互动。
_Avoid_: Patient, Appointment, Episode

**Queue Task**:
某次 **Encounter** 在候诊、叫号或岗位工作队列中的待处理工作。
_Avoid_: Appointment status, Encounter status

**Ambient Scribe Session**:
环境听写会话。接诊医生记录患者同意后持续转写，隐私暂停立即停采并计次；拒绝锁覆盖同一诊次，跨日仍有效。记录撤回拒绝只回到待知情，必须重新同意。医生主动按住口述属于本人编辑，不依赖环境听写授权。

**Ambient Scribe Segment**:
环境听写句段。按会话保留句序，同流同句原位修订，默认说话人待定。上游定稿与声学时间是否已知分别记录；未知时间尾句仅供人工查看，跨越或无法确定口述查体专道边界的句段不能作为查体出处。

**Consultation Record**:
一次 **Encounter** 中按发生顺序保存的医患对话轮次，包括医生发言、患者回答和患者持有的报告。它保留当时原文，不等同于医生整理和签署的临床文书。
_Avoid_: Clinical Document, chat transcript, medical record

**Diagnosis Draft**:
一次 **Encounter** 中尚待确认的当前诊断集合，包含主次角色和临床备注。它可以反复更新，但不是正式诊断事实。
_Avoid_: Diagnosis Confirmation, prior diagnosis, Condition history

**Diagnosis Confirmation**:
医生对一次 **Encounter** 当前诊断集合的正式确认修订。后续确认可以替代其当前效力，但不能覆盖或删除既有修订。
_Avoid_: Diagnosis Draft, immutable editing lock, prior diagnosis

**Clinical Risk Assessment**:
一次门诊或住院 **Encounter** 中受审计记录的床旁专病风险结构化评估，包括 Killip 心功能分级、入院心脏骤停、24 小时心绞痛发作次数、床旁 ST 段偏移确认、近 7 天阿司匹林使用、明确吸烟状态、早发冠心病家族史、已知冠脉狭窄 ≥50% 和既往自发性出血史（区分需医疗救治或干预的自发性出血与外伤／手术等非自发性出血）。未录入项保持“未记录”语义；已问但患者答不清记录为“不详”，两者均属计算缺项，不能按阴性计算，补录明确答案后恢复计算；首份已签发 12 导联心电图报告存在明确 ST 段结论时优先以其为客观依据。
_Avoid_: Free-text risk note, default negative history, Clinical Score

**Clinical Score**:
依据当前门诊或住院已确认的生命体征、检验检查、正式诊断与 **Clinical Risk Assessment** 得出的可复现量化临床评分或生理指标结果（如 CKD-EPI 2021 eGFR、Cockcroft-Gault CrCl、GRACE、TIMI UA/NSTEMI、PRECISE-DAPT、ASCVD 风险分层与 LDL-C 目标值），连同风险分层、客观依据引用及缺项清单呈现。它不接受未记录的临时参数覆盖，也不代替医生诊断与医嘱决策。
_Avoid_: Model prediction, manual calculator override, diagnosis

**Guideline Topic**:
经人工核对来源身份、版本、原件哈希、物理页码、关键原文与限定语完整性及适用范围的临床循证专题导航单元，同时关联对应场景需要核对的患者客观指标与缺项。它用于定位并校验现行指南原文，自身导航文字不构成临床结论证据。
_Avoid_: Free-text search query, unverified summary, standalone clinical rule

**Clinical Quality Alert**:
在处方／医嘱签发、门诊完诊、冠脉介入计划与出院病案等临床责任节点，依据已确认正式临床事实与确定性生理指标发现的临床路径或指南偏离警示。它不同于绝对禁止越权的药事与生理安全红线，允许负责医生优先补齐诊疗依据或提交受审计的 **Clinical Override**，但不替代文书完备性校对或 DRG 支付参考。
_Avoid_: Hard safety red-line block, document quality issue, DRG payment warning

**Clinical Override**:
负责医生针对特定 **Clinical Quality Alert** 选择受控临床原因并填写医学依据后，随原业务意图一并留存的正式越权决策记录。它与被确认的警示条目一同留痕，但不能绕过药事与生理安全红线。
_Avoid_: Silent bypass, unreasoned force flag, red-line exemption

**Diagnostic Closure**:
检查结果闭环。责任岗位持续追踪的院内或外部申请及报告版本集合。分批回报可逐批复核与放行，待回申请、有效放行的告知与处置、未完成的追回都保留在同一闭环。

**Result Release**:
结果放行。医生本人签批随访动作组，向患者开放已核对的确切报告版本对应的说明和下一步。每次放行独立保存当时的待回项目，后续追加版本不解除先前责任。

**Result Notification**:
结果告知。按单次放行记录通知进展。患者确认或有记录的电话核实可完成必要告知。消息已发送、患者已读取说明仅提供触达依据。

**Correction Recall**:
更正追回。报告更正撤回已触达的放行后，责任医生须按原放行记录追回处理结果。未受影响的说明继续有效。

**Report View**:
责任医生主动打开并成功呈现一份已签发诊断报告全文时，按就诊、医生、报告与版本记录的查看事实。页签切换、默认选中、后台预取或智能体读取均不构成 **Report View**，它也不等同于正式的 **Report Acknowledgement**。
_Avoid_: Report Acknowledgement, page open, auto-read

**Report Acknowledgement**:
当前有权执业医生对一份确切版本已签发诊断报告完成正式临床复核的业务事实，权限来自病例或住院记录写权限或另行授予的报告复核授权。它独立于 **Report View**，门诊由医生在签批或完诊时一并确认当前已查看的版本；每份报告版本仅保留一条复核事实，报告修订升版后新版本须重新查看与复核。详细裁决见[报告已阅与修订](../../architecture/examinations-and-reports.md#连续报告阅读集中已阅与不可变报告修订)。
_Avoid_: Report View, report status, report approval, passive read receipt

**External Document Verification**:
责任医生对照患者提交的外院原件，独立记录原件查看、身份与完整性核实及逐项采信或忽略所见的业务事实。它独立于本院的 **Report View** 与 **Report Acknowledgement**，未采信前不参与正式临床评分或决策。
_Avoid_: Local report acknowledgement, auto-import, patient self-report

**Encounter Completion**:
负责医生确认一次 **Encounter** 已满足临床收尾条件并结束本次诊疗责任的业务事实。它不等同于收费、发药、外部场景结束或病案归档。
_Avoid_: Discharge, Scenario completion, archive

**Bed Occupancy**:
一个床位在一段时间内被某次住院 **Encounter** 预占或实际占用的互斥事实。
_Avoid_: Encounter location, bed status text

**Recall Window**:
住院出区后未结算的一段有限时间：原床保留、诊疗事实保持可写，逾期或结算后进入清床。
_Avoid_: Undo, cancel discharge, revoke

## 临床请求、医技检查与执行

**Drug Concept**:
不绑定生产企业、批准文号、产品包装或医院可用性的药物语义概念，可表达成分以及临床必要的强度和剂型。
_Avoid_: Medication Product, hospital medication catalog item, Inventory Lot

**Medication Product**:
由注册或产品目录识别的具体药品呈现，包含剂型、规格、包装、企业和监管标识等产品属性。
_Avoid_: Drug Concept, Hospital Medication, Inventory Lot

**Hospital Medication**:
某所医院已启用的 **Medication Product**，拥有本院代码、可用范围、价格和处方规则，但不表示某个具体 **Inventory Lot**。
_Avoid_: Drug Concept, Medication Product, Inventory Lot

**National Medical Service**:
国家层面对检查、检验或治疗项目边界及计价单位的规范定义，不表示某所医院已经开展，也不拥有本院价格。
_Avoid_: Hospital Service, Charge Definition, Clinical Request

**Hospital Service**:
某所医院从 **National Medical Service** 选择并启用的服务项目，拥有本院代码、执行科室、可用范围、TAT、组合成员和报告模板。
_Avoid_: National Medical Service, Charge Definition, Clinical Request

**Charge Definition**:
医院对一个可收费项目固定的计价单位、币种、价格和生效日期定义；它不是患者已经发生的费用事实。
_Avoid_: National Medical Service, Hospital Service, Charge Item

**Clinical Request**:
临床人员对药品、检查、检验、治疗或耗材提出的单项意图。
_Avoid_: Prescription, template, execution record

**Imaging Request**:
对一项本院放射服务提出的 **Clinical Request**，记录冻结的服务定义和检查指征。它与检验申请共用申请生命周期，但拥有独立的草稿、操作和报告结构。
_Avoid_: Laboratory request, imaging order set, study

**Imaging Study**:
本院对一位患者完成一次影像检查的运行事实，拥有本院自己的检查标识。它引用 **Imaging Request**、**Encounter** 和 **Patient Identity**；图像是否可读属于读取时的状态，不改写这项事实。
_Avoid_: Imaging Asset, DICOM file, source study

**Pathology Consultation**:
门诊医生为既往接受过乳腺手术的患者开立的切片病理会诊：患者携带既往手术的 H&E 切片，由本院病理科出具会诊报告。它不是本院活检、冰冻切片或细胞学检查。
_Avoid_: Biopsy order, laboratory test, frozen section

**Functional Examination**:
对常规十二导联心电图、经胸超声心动图等床旁或功能科室检查提出的 **Clinical Request**，记录冻结的 **Hospital Service** 定义与检查指征，由本院功能检查结果签发结构化定量指标、文字所见与诊断印象，不依赖波形或超声影像文件，并纳入 **Report Acknowledgement** 与完诊门禁。
_Avoid_: Imaging Request, Laboratory test, raw waveform file, echocardiogram video

**Request Orchestration**:
一组 **Clinical Request** 或建议之间的组合、选择、条件和顺序。
_Avoid_: Order set template, prescription, execution plan

**Order Set Template**:
版本固定的专病 **Clinical Request** 组合定义，可结合患者当前有效过敏、肾功能指标与结构化生命体征筛选候选、剔除禁忌项并标注缺项待核实原因，产出待医生核对确认的医嘱或检查建议草稿。它不代表已下达的正式请求，调用本身也不产生收费、已签发申请或已生效 **Prescription** 与医嘱。
_Avoid_: Clinical Request, Request Orchestration, automatic order execution

**Prescription**:
按处方号和业务规则归组、用于审核、收费与调剂的一组药品 **Clinical Request**。门诊同一次就诊允许并存多张有效处方（西药／中成药按本院药房与国家参考外延分张且每张至多 5 味自动拆方，本院处方签发后即开放收费与药房调剂，外延处方零院内计费）；单张撤回或退回的处方保留原签署与支付历史并退出后续发药与收费候选，不影响同病例其他有效处方，医生可原位修改重签或补开新处方。
_Avoid_: MedicationRequest, Request Orchestration

**Downstream Return**:
药师审方、病区护士校对、住院药师发药或医院系统在执行前退回临床请求的业务事实，须明确来源和理由。医生可在原位置继续已有草稿，或复制原内容修改后以新组重新签批，也可明确放弃；原签批事实不被覆盖。未处理退回阻止门诊完诊，完诊或离院后的迟到退回仅供历史回看。外部已完成组后续有效退回或取消仅作只读更正，医生可查看来源与理由，不能重签或放弃，不阻断完诊。业务边界见[下游退回与新组重签](../../architecture/orders-and-pharmacy.md#下游退回与新组重签)。
_Avoid_: Execution failure, prescription withdrawal, refund

**Execution Plan**:
根据长期或重复 **Clinical Request** 展开的待执行时点和工作安排。
_Avoid_: Clinical Request, administration record

**Dispense**:
药房依据药品 **Clinical Request** 准备并交付具体数量和批次药品的事实。
_Avoid_: Medication order, Administration

**Administration**:
患者实际接受或明确未接受一次药物给药的事实。
_Avoid_: Dispense, Execution Plan

**Material Estimate**:
针对一项计划治疗整理的可能使用耗材、预计数量和预计费用。它表达预测，不证明已经形成预留、实际使用或费用。
_Avoid_: Treatment Material Reservation, Material Use, Charge Item

**Treatment Material Reservation**:
某次住院为后续治疗保存的耗材预计用量记录，用于表达已确定的费用推演计划。它不表示库存已被锁定或耗材已经使用。
_Avoid_: Material Estimate, Inventory Reservation, Material Use

**Material Use**:
某次实际治疗中使用特定耗材及数量的事实。它可以与原 **Treatment Material Reservation** 关联，但不由预计数量证明。
_Avoid_: Material Estimate, Treatment Material Reservation, Inventory Movement

**Clinical Document Revision**:
对已签署临床文书的更正、替代或补充所形成的新业务文书。
_Avoid_: Database version, overwrite

## 费用与医保

**Charge Item**:
由诊疗、药品、耗材或服务产生的可计费活动及金额事实。
_Avoid_: Payment, Invoice line ID list

**Account**:
用于归集某个患者或 **Encounter** 相关费用的上下文。
_Avoid_: Cash balance, insurance fund account

**Invoice**:
向付款方汇总应付项目和金额的账单。
_Avoid_: Payment, fiscal electronic receipt, tax invoice

**Payment Transaction**:
一次收款或外部支付尝试及其结果。
_Avoid_: Invoice, PaymentReconciliation

**Payment Tender**:
一笔 **Payment Transaction** 中某种付款方式及其金额组成，例如现金、银行卡或移动支付。它描述付款方式，不表达这笔钱抵扣哪些费用。
_Avoid_: Payment Allocation, insurance benefit allocation

**Payment Allocation**:
某次收款与其所属 **Encounter** 内费用或结算用途之间的金额关联。它不表示付款方式拆分或跨就诊转款。
_Avoid_: Payment Tender, patient wallet transfer

**Refund Transaction**:
引用原 **Payment Transaction** 的反向资金交易。
_Avoid_: Delete payment, invoice reversal

**Financial Adjustment**:
对既有费用、收付或 **Insurance Settlement** 作出的关联更正事实，保留原始事实及更正关系。它不同于撤回 **Clinical Request**、重新入院或病案解档。
_Avoid_: Delete transaction, clinical withdrawal, unarchive

**Insurance Settlement**:
医保对一组申报费用作出的结算业务事实及基金分配结果，可区分基金、个人账户和患者自付。患者待遇结算不同于医院侧 DRG 付费。
_Avoid_: Insurance API call, person query, Payment Transaction

**DRG Grouping**:
按一套适用的疾病诊断相关分组方案，将一次住院的主次诊断、实际操作及所需患者和住院属性归入病组的结果。它不表达患者报销金额或医院已经收到的资金。
_Avoid_: Disease-name lookup, insurance reimbursement, Payment Transaction

**DRG Payment Estimate**:
依据住院 **DRG Grouping** 结果与适用付费方案推算的医院侧支付参考（也称 DRG 支付参考额）。它不同于患者医保待遇、实际收费、医保最终核定结果或医院完整收入。
_Avoid_: Patient reimbursement, charge limit, confirmed revenue, profit

**Unbilled Commitment**:
已正式开立但尚未 **Dispense** 或执行而未形成正式收费的住院项目估算，按已确认数量与价格计入推演，不生成正式 **Charge Item**。
_Avoid_: Charge Record, Inventory Reservation, draft cost

**Projected Total Charge**:
住院 DRG 费用推演口径下的预计总收费，由已发生收费净额、**Unbilled Commitment**、**Treatment Material Reservation** 未消耗余量及当前草稿费用组成，同一项目跨阶段流转不重复计算。它只覆盖本次推演实际纳入且已知价格的项目，不表示医院成本或完整收入。
_Avoid_: Hospital cost, confirmed invoice total, DRG Payment Estimate

**DRG Reference Headroom**:
**DRG Payment Estimate** 减去已发生收费净额（当前剩余参考空间）或减去 **Projected Total Charge**（预计剩余参考空间）的差额；负数表示已超或预计超出参考额，超出部分称为已超或预计超参考额金额。差额仅用于提示收费相对参考额的位置，不等于医院亏损或临床开具上限。
_Avoid_: Hospital profit/loss, clinical spending cap, patient balance

**Fiscal Electronic Receipt**:
财政电子票据平台开具、红冲或换开的法定票据及其号码和状态。
_Avoid_: Invoice, Payment Transaction

## 库存

**Inventory Lot**:
在特定位置、具有相同品项、生产批号和效期的一批库存。
_Avoid_: Medication, catalog item

**Inventory Reservation**:
为尚未完成的业务预留库存数量的事实。
_Avoid_: Dispense, Inventory Movement

**Inventory Movement**:
库存数量从来源到去向或因盘点损益发生的不可覆盖变化记录。
_Avoid_: Balance overwrite, stock status

**Trace Code**:
跟踪特定药品或耗材包装流转的唯一业务编码。
_Avoid_: Lot number, product code

## 专病能力平台

**External Document**（外院资料原件）：
患者经诊前入口提交的图片或 PDF，以 `DocumentReference` 标记患者来源和版本。已核对的复诊患者可补交完整报告，补件独立登记并关联被补充的历史版本。当前责任医生可以检视或忽略归档。归档保留历史，原件到期只停止提供文件。上传与归档均不构成本院采信。见[外院资料原件](../../architecture/examinations-and-reports.md#外院资料原件)。

**Clinical Reported Fact**:
诊前本人或家属陈述、环境听写、随访回复与外院手工录入形成的患者自报事实；保留真实机构范围、四态、原文、出处版本与登记主体，修正通过同患者取代链留痕。医生采纳引用它的原位草稿或单独采信后，满足原资格规则的明确值才可用于计算，未知和未问仍为缺项；采信不替代外院身份核对放行。[口述查体专道](../../architecture/outpatient-workflows.md#门诊知情听写与医生口述)事实不能单独或批量采信，只能由医生在中栏核对原句后逐条采纳或指定草稿修改采纳。见[患者自报事实合同](../../architecture/clinical-decision-support.md#患者自报事实与草稿采纳)。

**Clinical Fact Ledger**:
只读、按需从本院 FHIR R5 正式记录、**Visible Source History**、**Clinical Risk Assessment** 与 **Clinical Reported Fact** 誊写生成的标准化患者临床事实视图。每条事实保留来源系统、时点、标本、方法、确定性质量标记及医生正式核实状态，并区分明确有、明确否、尚未询问与已问但不详四种存在态；后两态核实后仍属缺项（见[四态床旁答案合同](../../architecture/clinical-decision-support.md#四态床旁答案与确定性缺项)），供下游评分、质控与专病运行时读取，不覆盖原始正本，也不暴露 **Case Truth**。
_Avoid_: Mutable shadow database, free-text case summary, Case Truth

**Patient Disease Pack Enrollment**:
患者接受某一专病长期管理的责任事实，独立于某次就诊或计划采用的包版本和选择，保留建议、生效或退出状态及来源、依据、责任人与业务时间。医生确认须有当前责任主体写权，患者可读及就诊内停用均不等同于长期管理的变更。实现合同见[患者长期入组与主体绑定](../../architecture/clinical-decision-support.md#患者长期入组与主体绑定)。

**Subject Disease Pack Adoption**:
医生对特定就诊、患者或计划采用专病包的决定。锁定版本和明确选择仅属于该主体，停用不代表退出长期管理。

**Care Plan**:
照护计划。责任医生从门诊病例或患者主体选取随访方案，个体化目标、日程和处置条件后本人签批生效。随访方案是专病包中的可复用声明，主体采用锁定包版本与选择，照护计划独立记录患者的执行安排与责任范围。退出长期管理不终止计划。

**Care Plan Revision**:
照护计划修订。同一计划内版本号唯一的不可变完整快照，保存签批时的目标、个体化方案、来源主体、作者岗位与修订缘由。首次生效生成第 1 版，计划版本号与专病包版本、方案版本分别记录。

**Disease Pack**:
不含可执行代码的纯数据专病配置包，按固定结构声明激活条件、诊疗阶段、任务级就绪字段要求、公认平台公式引用、工具白名单及禁止动作，在公共层与医院本地适配层叠加后以只收紧不放宽的规则驱动临床运行时。
_Avoid_: Hardcoded TypeScript specialty module, executable plugin script, hospital-only local catalog

**Recognition Pack**:
与完整专病包共用同一数据格式但聚焦易漏诊疑难或罕见病线索提示的专病包类型，仅声明跨时间结构化触发条件、不适用人群与提示规范，不包含组套或治疗阶段。
_Avoid_: Automated treatment pathway, full specialty management pack, diagnostic order engine

**Concept Vocabulary**:
分本院目录项、平台概念与国家/国际标准编码三层组织的受控临床概念词表，显式记录 SKOS 映射关系（`exact`、`close`、`broader`、`narrower`）与复核生命周期（`proposed`、`reviewed`、`approved`、`deprecated`）；仅复核通过且精确等价的映射允许驱动临床评分与安全红线。
_Avoid_: Unverified fuzzy synonym table, hardcoded drug-name array, implicit code equivalence

**Knowledge Claim**:
绑定指南原文逐字引文、页码定位与结构化适用条件的原子专病知识主张，与面向临床导航的专题说明分层管理；须经九状态发布流转与执业医生身份签署方可进入正式发布快照，未签署知识仅能标为试用版并显式提示未经医生检查。
_Avoid_: Unanchored free-text summary, unsigned authoritative clinical rule, mutable in-place claim overwrite

**Offline Knowledge Pipeline**:
在临床运行时之外借助受控模型流起草候选知识主张并执行原文锚点、逐字引文、概念映射与越界细节结构校验的离线知识治理流水线，配套提供指南跨版本差异仲裁队列与概念映射降级影响评估；临床在线运行时不开放任何直接写知识入口。
_Avoid_: Online self-modifying knowledge base, unreviewed auto-overwrite on guideline update, runtime write-knowledge agent tool

**Clinical Prompt Card**:
平台在六个同步诊疗时机与异步报告更新时机统一呈现的非阻断或警示提示卡（含指南知识、缺项追问、排雷清单、退出总结、不适用边界、无指征黄牌、表型识别与质控映射），默认投递模式为“展示”并绑定依据事实版本。
_Avoid_: Autonomous order execution, silent auto-override

**Clinical Prompt Timing**:
临床工作流中确定性触发统一提示卡求值的六个同步节点与异步报告更新时机（接诊开屏、组套草稿选择、医嘱/处方签署前、完诊、PCI 计划、出院及报告到达/修订），确保正确建议只在正确时机弹出。
_Avoid_: Arbitrary background cron prompt, live model chat interrupt

**Risk Tag**:
挂靠在 **Clinical Prompt Card** 与多包并排展示上的结构化临床风险标记（含来源包、严重程度与触发条件），在多专病共存时保留各自来源标签并排提示。
_Avoid_: Cross-pack winner arbitration, hidden alert suppression

**Care Protocol**:
由 **Disease Pack** 声明的版本化纵向随访与照护方案，定义适用阶段、相对计划生效日的候选随访时点与允许窗口、按概念编码组织的采集项（症状问答、测量值、用药依从）、宣教节点、确定性异常分级规则（`urgent-red-flag`、`same-day-manual`、`routine`）、升级阈值、必须面对面的时点、退出条件与转介条件；它作为可由临床人员审核并落实到患者的随访蓝图，不直接替医生自动下达医嘱或发起强制处置。
_Avoid_: Hardcoded follow-up cron, automated treatment plan, clinical order execution

**Summary Block**:
由 **Disease Pack** 声明、供门诊摘要工作面按需呈现的结构化态势展示单元，包含关键指标与评分（显式标注缺失输入）、多时点趋势与跨期结构化病灶对照三类。**Summary Block** 只客观呈现患者当前与纵向临床态势，不包含建议动作、处方草稿或临床处置结论。
_Avoid_: AI narrative summary, recommendation card, order draft, action checklist
