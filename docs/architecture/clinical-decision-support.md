# 临床决策支持与质控

本文定义跨门诊与住院共享的受审计专病结构化风险评估与确定性临床算子内核、版本化心血管与术后专病医嘱组套及禁忌预筛、离线免费指南全文库与共享指南专题注册表，以及四节点双层事中临床质控与受审计 `Clinical Override` 合同。门诊病历签署与完诊门禁见[门诊业务流程](outpatient-workflows.md)，住院手术与 PCI 选型见[住院与手术流程](inpatient-workflows.md)，声明式药事安全规则见[处方、医嘱与药事](orders-and-pharmacy.md#门诊与住院共享声明式药事安全规则)。

## 专病风险结构化评估与确定性临床算子

门诊与住院共用受审计的结构化临床体征与专病风险评估底座：门诊分诊生命体征（`triage.record`，支持身高体重并生成 `Provenance`）与住院护理生命体征（`inpatient.vital-signs.record`）提供客观体征输入；门诊（`encounter.risk-assessment.record`）与住院（`inpatient.risk-assessment.record`）共用 `clinical_risk_assessment` 单调修订表、FHIR `Observation` 与 `Provenance` 记录心血管缺血及出血危险分层所需结构化临床观察（区分自发性需医疗干预出血与外伤／围术期非自发性出血等临床属性）。所有尚未明确录入的观察项一律保持 `null`（未记录），严禁在持久层或计算层隐式假定为正常或阴性；其中有效 ST 段偏移结论严格锁定本次就诊／住院首份已签发 12 导联心电图报告，仅在首份报告无明确 ST 段结论时回退床旁结构化评估，绝不以晚发复查心电图覆盖首诊缺血表现。

只读风险评分接口（门诊限当前主接诊责任医生的 `doctor.case.clinical-scores.read`，住院限有权读取岗位的 `inpatient.clinical-scores.read`）拒绝调用方传入任何未落库的临时覆盖数值，严格按当前活动时点或就诊结束／出区截止时点（已完诊门诊或已出区住院自动截断晚于本次就诊的跨次记录，保证历史可复现）抽取已确认客观记录，调用纯函数内核 `@clinmesh/core/clinical-scores` 确定性计算肾功能、急性冠脉综合征缺血风险、双抗出血风险与血脂靶标六项算子（`ckd-epi-2021-egfr`、`cockcroft-gault-crcl`、`grace-acs`、`timi-ua-nstemi`、`precise-dapt`、`ascvd-ldl-target`），内置肌酐、血红蛋白与血脂常规双轨单位精确换算；任一必需客观输入缺失时统一返回 `status: 'incomplete'` 与具体缺项清单 `missingInputs`，不调用模型估算或兜底填补。算子边界与可复现取舍见[确定性临床风险算子决策](../decisions/implemented/architecture/2026-11-17-deterministic-clinical-risk-scores.md)。

## 心血管专病与术后医嘱组套及禁忌预筛

门诊与住院共享版本固定且携带内容 SHA-256 指纹的 `Order Set Template` 注册表（`catalog.order-set-templates.list` v3），覆盖胸痛首诊急查（`chest-pain-stat-workup`）、冠心病入院基线评估（`cad-admission-baseline`）、对比剂肾损高危围术期水化（`cin-perioperative-hydration`）、冠心病／PCI 二级预防标准用药（`cad-pci-secondary-prevention`），以及两套按已完成术式编码匹配的住院术后成套医嘱模板——PCI 术后标准成套医嘱（`pci-postop-standard`，含水化、心电监护与穿刺部位压迫制动护理、术后心肌标志物／心电图与次日肾功及血常规复查）与普外术后标准成套医嘱（`general-surgery-postop-standard`，含补液、切口与生命体征护理及术后血常规、肾功与电解质复查）；病房术后护理成员以 `kind = 'service'` 表达且仅限住院适用、不含 `routeCode`。

零正式副作用草稿预装配接口（门诊 `doctor.case.order-set-drafts.read` 限责任医生，住院 `inpatient.order-set-drafts.read` v3 限主管医生并支持可选 `surgeryExecutionId` 按已完成手术编码自动匹配术后组套；跨适用范围调用返回 `ORDER_SET_SCOPE_NOT_APPLICABLE`）读取当前患者有效确认药物过敏、`ckd-epi-2021-egfr`、最新结构化生命体征与体重，以及住院当前在执医嘱与在途医技申请，经纯函数 `@clinmesh/core/order-set-screening` 将每个组套成员按 `unavailable > excluded > skipped > needs-review > ready` 优先级分类：

- **硬禁忌直接剔除（`excluded`）**：命中有效已确认药物过敏（携带过敏原编码与显示名）、严重心动过缓／低血压生理禁用阈值或严重肾功能不全禁用阈值时，直接从可勾选项剔除并返回 `matchedCatalogId`、客观观测值与来源引用，绝不跨药品自动改选替代药，且优先级严格高于术前已在用跳过。
- **术前已在用与在途去重跳过（`skipped`）**：当患者已存在同品规在执医嘱（`already-active-order`）、同药理互斥类在执药嘱（`mutually-exclusive-active-order`，如已在用替格瑞洛或瑞舒伐他汀时自动跳过氯吡格雷或阿托伐他汀）或同项目在途未完成医技申请（`in-flight-investigation`）时，标为 `skipped` 并计入 `counts.skipped`，在界面以「术前已在用 · 默认跳过」分区与硬禁忌明确区分，避免误导为临床禁忌。
- **缺依据显式待核实（`needs-review`）**：缺少生命体征、体重或近期肾功能检验输入时统一标为 `pending-verification`，默认取消勾选供医生核实，绝不静默假定指标正常；住院医技目录同步区分项目未开展（`catalog-unavailable`）与未声明住院价目（`catalog-unpriced`）。
- **零正式写入与客户端灌入**：预装配读取不产生任何正式医技申请、处方、住院医嘱或账项；门诊开单器、住院普通开嘱器与住院术后医嘱重整统一编排器按需拉取预筛结果灌入客户端待开清单（病情更新后重新套用时自动移除新剔除项并取消勾选新待核实项），最终由医生核对后走既有正式 Command 签发。设计取舍见[专病医嘱组套与禁忌预筛决策](../decisions/implemented/architecture/2026-11-18-cardiology-order-set-templates.md)与[手术通知单停续术前医嘱策略与术后成套医嘱重整决策](../decisions/implemented/architecture/2026-11-25-preop-order-policy-and-postop-order-sets.md)。

## 免费指南全文库与共享指南专题注册表

### 离线指南全文库、叠加校验、人群隔离与共享正文

免费临床指南使用独立 SQLite 维护来源元数据、物理页原文定位与 FTS5 trigram 全文索引，与业务及 Reference 数据库迁移解耦；所有全文与缓存仅驻留本地数据目录，临床业务请求期间绝不发起外部网络下载（部署准备见[免费指南全文同步](../guides/deployment.md#免费指南全文同步)）。常规安装入口加载独立固定 Release：核验原件哈希、派生正文、定位核验记录与规模后，施加静态叠加层的来源人群／专科标注与已校验单页勘误并整包事务入库；可信本地验证在显式开启 `CLINMESH_GUIDELINE_LOCAL_EVALUATION=true` 时仅放行清单登记的 `local-evaluation-` 来源（保留原始许可、哈希与可读页范围，不代表商业授权，操作见[冠心病资料的本地流程验证](../guides/deployment.md#冠心病资料的本地流程验证)）。相同文献版本的完整正文在底层共享单份存储与检索索引，撤回、被替代或正文损坏状态沿 `derivedFromSourceId` 稳定来源链向下游全部派生记录单向传播（派生停用不反向污染原来源），任何完整性损坏均同时阻断同源内置短引文回退（表边界见[存储合同](storage.md#99-数据库迁移边界)）。

指南检索对患者实行确定性人群隔离：按患者出生日期与挂号业务就诊日（缺失时回退当前 Epoch 虚拟时间，缺失／非法／晚于参考日则降级为 `all-only`，绝不读取宿主机挂钟时间）在上海时区日历下计算整周岁——满 18 周岁为 `adult`（仅匹配 `adult` 与 `all` 来源），未满 18 周岁为 `pediatric`（仅匹配 `pediatric` 与 `all` 来源），`all-only` 仅匹配全人群来源；派生来源沿整条祖先链继承人群边界。人群条件纳入 LRU 检索缓存键、全库 `revision` 与建议指纹，因人群不匹配排除的来源不记入表征撤回／损坏的 `inactiveSources`（`internal-testing` 部署策略下，成人上下文可检索已核验成人与全人群来源，儿科血液肿瘤规范保持零召回）。检索先按用途许可、人群、完整性与祖先有效性过滤，合并共享正文后再按主题相关性层分轮选取各独立正文最佳与后续段落，最多输出 8 段完整原文（总上限 48 KiB，不以摘要替代原文）。全文库与叠加隔离见[免费指南全文库决策](../decisions/implemented/architecture/2026-10-16-free-guideline-corpus.md)。

### 共享指南专题注册表

门诊与住院共用经逐字核对且版本固定的 `Guideline Topic` 注册表，专题定义全部由已激活的纯数据 `Disease Pack` 动态装配（其中心血管五项专题归属 `coronary-cad`，`t2dm-renal-medication` 专题归属独立合入的 `t2dm-renal-care`），按专题标识与内容指纹校验注册专题（未注册返回 `404`），并与医院层（ClinMesh 通用检验组合等全科室能力）隔离。

每个注册专题绑定来源身份、版本、SHA-256、物理页码、必须完整保留的原文条款与限定语片段（兼容 PDF 软连字符与断行连字符规范化校验）及适用限制说明，同样受最多 8 段、48 KiB 预算约束。门诊（`doctor.case.guideline-topics.read`）与住院（`inpatient.guideline-topics.read`）提供零模型调用的同步专题依据读取，直接返回核验通过的原文段落、限定语、当前患者已落库客观指标（复用六项确定性临床评分及已签发心电图、心超 LVEF、冠脉造影狭窄率／FFR、糖化血红蛋白与有效 PCI 选型计划）与具体缺项清单；一旦来源缺失、撤回、人群隔离不匹配或页码限定语残缺，立即明确降级为 `unavailable` 并说明原因，严禁截断限定语输出残缺依据。门诊诊疗建议在可见病例命中注册专题时优先并入已核验专题段落并按正文去重，剩余预算再补充常规全文检索。专题注册表与手术单解耦见[共享指南专题注册表决策](../decisions/implemented/architecture/2026-11-17-shared-guideline-topic-registry.md)。

## 循证核查与内置临床助手协同

旧版后台异步门诊 AI 诊疗建议与住院后台指南生成流水线已在主干清理中剥离；当前循证决策支持统一以**确定性临床算子 + 专病组套预筛 + 同步 `Guideline Topic` 原文核验**为权威只读底座，并与工作台内置 `Clinician Assistant`（经 `hisOperationCatalog` 只读查询与 `macro_clinical_briefing` / `macro_outpatient_write_preflight` 协同）衔接，绝不直接绕过医生创建任何正式临床资源。

## 双层事中临床质控与受审计 Clinical Override

### 四大责任关口与红线／警示双层规则

门诊与住院在四个关键临床写操作关口共用一套基于正式临床事实与确定性 `ckd-epi-2021-egfr` 算子的零模型事中临床质控纯引擎，并通过 `encounter.clinical-quality.read` 与 `inpatient.clinical-quality.read` 暴露无副作用只读预检：

1. **门诊处方与住院医嘱签发关口**（`encounter.issue-prescription`、门诊处方准备确认、`inpatient.order.issue`）：联合声明式药事安全规则与近期客观肾功能记录，区分绝对用药红线与缺血肌酐／抗菌药指征条件警示（既有药事拒绝同步附带 `error.clinicalQuality` 阻断摘要）。
2. **门诊完诊关口**（`encounter.complete`）：核对急性胸痛主诉或诊断病例是否已完成已签发 12 导联心电图及心肌损伤标志物评估（`CHEST_PAIN_WORKUP_INCOMPLETE`）。
3. **冠脉介入计划与选型确认关口**（PCI 术式 `inpatient.surgery.request`、同台造影转 PCI `inpatient.surgery.convert-to-pci`、`inpatient.pci-selection.confirm`）：核对最新已签发冠脉造影报告是否存在功能学非缺血临界病变（`FFR > 0.80`）仍拟行 PCI 介入（`PCI_NON_ISCHEMIC_LESION`）；造影前已先开立 PCI 申请并由造影报告自动生成选型草稿时，耗材清单整批确认前必须先经 `inpatient.pci-selection.confirm` 完成质控核对或越权登记。
4. **住院出院医嘱与离院后病案提交关口**（`inpatient.discharge.issue`、离院后 `inpatient.record.submit`）：对冠心病或本次住院已实施 PCI 病例，按出院医嘱截止时点核对是否已开立长期抗血小板（`DISCHARGE_ANTIPLATELET_MISSING`）与他汀类（`DISCHARGE_STATIN_MISSING`）二级预防医嘱（停嘱时点追溯同时覆盖 `inpatient.order.request-stop` 以及 `stop-on-completion` 手术终结的 `inpatient.surgery.complete` / `inpatient.surgery.execute` / `inpatient.surgery.finalize-standby` 审计事件；在院期间仅保存主操作预分组快照不触发出院质控；出院医嘱与离院首页提交各自独立校验并留存越权记录）。

两层质控规则实行严格的越权边界隔离：

- **第一层药事与生理安全红线（`CLINICAL_QUALITY_RED_LINE`）**：包含已证实 `ckd-epi-2021-egfr < 30` 拟开立二甲双胍或达格列净（`RENAL_CONTRAINDICATED_MEDICATION`）、明确有效药物过敏冲突（`MEDICATION_ALLERGY_CONFLICT`）、超出单次或单日剂量极量（`MEDICATION_DOSE_LIMIT_EXCEEDED`）以及互斥药理类别重复叠加（`MEDICATION_CLASS_DUPLICATION`）。命中第一层红线时，即使请求附带 `clinicalOverride` 也一律以 `409` 硬性拒绝，不写入任何正式事实。
- **第二层临床路径与指南偏离警示（`CLINICAL_QUALITY_ALERT`）**：包含开立双胍／SGLT2i／MRA 时缺少近期血肌酐记录（`RENAL_CREATININE_MISSING`，与上述已证实 `eGFR < 30` 硬红线严格区分）、单纯病毒性呼吸道感染无细菌指征开立抗菌药（`ANTIBIOTIC_WITHOUT_BACTERIAL_INDICATION`）以及上述第 2–4 关口路径偏离。未附有效越权声明时返回结构化 `409` 警示；负责医生或经授权 Agent 使用新幂等键提交覆盖当前全部触发警示编码的受控 `reasonCode`（禁忌／高出血风险、外院或床旁结果已核实、已同步开单并安排随访、患者知情拒绝、专科个体化判断、急危重症优先处置）与医学说明 `note` 后，共享 Command 在同一 SQLite 事务内原子提交业务事实、`clinical_quality_override` 记录、回执 `clinicalQuality` 摘要、`AuditEvent` 详情与 `Action Trace` 的 `ClinicalQualityOverride/<id>` 引用。分层架构见[双层事中临床质控决策](../decisions/implemented/architecture/2026-11-18-two-tier-clinical-quality-gates.md)。

<a id="与门诊病历完备性质控的职责边界"></a>

### 确定性事中质控与文书签署门禁的职责边界

双层事中临床质控引擎运行在共享写 Command 事务内，是零模型的确定性规则门禁，针对正式医嘱、完诊、介入手术与出院四个不可逆临床责任节点执行硬性安全阻断与受审计越权留痕；[十二字段结构化病历签署与专科病史策略](outpatient-workflows.md#专科动态病史策略与不可变文书签署修订)则保障结构化文书完整性与电子签名不可变链，两者职责正交、互不替代。

## 临床事实总账与可插拔专病包底座

### 只读按需的临床事实总账与受审计核实

门诊（`doctor.case.clinical-fact-ledger.read`）与住院（`inpatient.clinical-fact-ledger.read`）共用只读、按需生成的 `Clinical Fact Ledger` 引擎（`@clinmesh/contracts/clinical-fact-ledger` 与 `@clinmesh/core/clinical-fact-ledger`），不另外落库复制正本，统一通过来源规则将本院 FHIR R5 正式资源（含完整批次且认人通过的院内多源接入结果，保留各来源 `sourceSystemId`）、`Visible Source History`、`Clinical Risk Assessment` 与下述患者自报事实誊写为覆盖八类临床数据的 14 字段标准化事实（排除草稿、未签发报告、病历全文与 `Case Truth`）。总账严格保持方法隔离（例如高敏肌钙蛋白 I、常规肌钙蛋白 I 与肌钙蛋白 T 独立成账）、支持任意 `asOf` 截止时点无回漏重现（仅纳入当时已入库且未作废版本，报告更正时精确保留旧时点视图）及公共层默认有效期校验；并在誊写期标出三类确定性拦截标记——`suspicious`（非白名单单位、超生理范围、报告早于开单、性别常识矛盾）、`conflict`（同标本同项目矛盾结果双双保留）与 `external-unverified`（外院历史默认待核实）。任一标记事实及过期事实默认标记 `eligibleForScoringAndRedLine: false`，不参与临床评分与药事/肾功能红线判定，直至责任医生通过受审计写命令（`doctor.case.clinical-fact-verification.record` / `inpatient.clinical-fact-verification.record`，落库 `clinical_fact_verification` 并写入 `AuditEvent` 与 `Action Trace`）正式核实并放行至同一截止时点之后（取舍见[临床事实总账与院内本地接入决策](../decisions/implemented/architecture/2026-11-24-clinical-fact-ledger-and-local-ingestion.md)）。

### 四态床旁答案与确定性缺项

床旁问答与事实总账统一区分 `present`（明确有）、`absent`（明确否）、`not-asked`（尚未询问）与 `unknown`（已问但患者答不清）。旧风险概念的明确答案须匹配对应字段的类型、枚举和数值范围，且仅携带一个非空值；两类写入口均在持久化前拒绝错误输入（`INVALID_INPUT`），整次写入不改变已有事实。门诊与住院现有风险面板均可选择不详，数值问题同样支持；通用答案用可选 `presence: 'unknown'` 表达，且与任何非空布尔、数值或文本答案互斥。省略标记的旧请求和历史答案仍按值推导，空值为未问，数值 0 保持对应概念的原有含义。原始回答文字保留在出处，计算用的旧风险结构以 null 表达两种缺项；风险读取的可选 `questionnaireAnswers` 保留两者区别，并兼容历史命令回执。

两种缺项均不能参与评分、红线、指征、表型、包触发、知识规则或输出评分器的已知依据，医生核验也不能解除该限制；明确阴性仍可参与支持阴性的判断。旧库的风险与问卷修订号独立累加，仅用于各自版本校验，不能比较它们的大小判定字段先后。读取与写入合并前共用按主体、概念重放的对账规则：同一来源中未变化的累计值保留原回答时点，实际字段变动才形成新事实；跨来源仅在可信写入引用或实际变动时间能证明先后时覆盖。时间相同或历史不完整而无法证明先后时，保留已知阳性，并在事实出处 `reconciliationSources` 中记录双方引用、版本、时间、存在态与原值，留待医生明确填写确认；无关问答及空风险补丁不解除该待确认出处。新问卷快照在持久化 JSON 中携带本次明确填写的条目码、已读取的风险观察引用与同事务风险写入标记，由服务端构造，外部答案输入不能指定这些字段；旧数组格式继续可读。风险空补丁同样同步累计答案，保留未修改的不详。读取对齐项时，记录人和时间随取值归属同一原始正本，其他通用问答保留原有出处。总账按同一规则串联两类正本的实际回答变化，最新不详或清空取代旧已知值，历史 `asOf` 仍可重现，补录明确答案后恢复计算；总账 `unknownCount` 单列不详，旧持久回执缺少该字段时解析为 0。住院 `packMissing` 与提示卡分别标示患者答不清和尚未询问，不详仍计缺项。床旁问卷持久层接受统一五主体，但公开床旁读写入口仅限门诊与住院。取舍见[四态床旁事实与缺项语义](../decisions/implemented/architecture/2026-12-10-bedside-fact-unknown.md)。

### 患者自报事实与草稿采纳

`clinical-evidence` 独占权威表 `clinical_reported_fact`，四类来源固定为 `clinmesh-previsit-intake`、`clinmesh-ambient-scribe`、`clinmesh-followup-reply`、`clinmesh-external-manual-entry`。登记端口只在调用方已有命令事务中使用，核验患者和五值主体归属；来源引用、版本、条目键相同的回调重放返回原事实，同键异内容返回 `409 CLINICAL_REPORTED_FACT_CONFLICT`。修正新增同患者取代行且链不分叉，保留旧事实与核验。诊前值 JSON 和总账保留 `respondent: self | family` 来源快照；事实出处包含登记人、登记时间与主体、条目键。总账按 `asOf` 同时截断业务、登记及核验时间，新版不继承旧核验。

四来源均以 `provisional` 与 `reported-unverified` 进入总账，机构范围仍反映本院／外院；外院手工录入始终保持外院范围。医生本人采信后合法明确值才按原资格规则参与评分、红线与规则，未知、未问、被取代、拒绝及非法单位不会被采信解除。已采信的结构化风险陈述按下表补充评分输入，各字段复用原风险字段的类型、枚举与范围，保留确切来源引用和版本；已有明确床旁记录优先，不详仍计缺项，不复制或修改床旁正本，也不将患者自述体征转换为实测生命体征。

| 自报事实概念（`bedside-questionnaire`） | 评分输入 | 消费算子 |
| --- | --- | --- |
| `angina-episodes-24h` | `anginaEpisodes24h`，0–100 整数，0 为明确阴性 | TIMI |
| `aspirin-used-last-7-days` | `aspirinUsedLast7Days`，布尔 | TIMI |
| `cardiac-arrest-on-admission` | `cardiacArrestOnAdmission`，布尔 | GRACE |
| `family-history-premature-cad` | `familyHistoryPrematureCad`，布尔 | TIMI |
| `killip-class` | `killipClass`，I–IV | GRACE |
| `known-coronary-stenosis-ge-50`（兼容 `known-coronary-stenosis-ge50`） | `knownCoronaryRevascularizationOrStenosisGe50`，布尔；缺项名为 `knownCoronaryStenosisGe50` | TIMI、ASCVD |
| `prior-bleeding-history` | `priorBleedingHistory`，`spontaneous / non-spontaneous / negative` | PRECISE-DAPT |
| `smoking-status` | `smokingStatus`，`current / former / never` | TIMI、ASCVD |
| `st-segment-deviation`（兼容 `st-segment-deviation-bedside`） | `stSegmentDeviation`，布尔 | GRACE、TIMI |

冠脉狭窄输入保留原正式冠脉史与床旁记录的裁决规则，仅在两者都缺失时补充已采信自报；ST 段偏移仍由首份已签发 12 导联心电图的明确结论优先，其次床旁明确评估，均缺失时才使用已采信陈述。心搏骤停、Killip 分级、24 小时心绞痛次数、近 7 天阿司匹林及 ST 段偏移自报仅补充事实原主体类型与编号均匹配当前门诊或住院的评分；患者、计划、闭环或其他就诊主体上的同名自报不填补本次缺项。吸烟、早发冠心病家族史、既往出血及已知冠脉狭窄仍按患者全量总账读取。CDS 评分与平台六公式宿主共用此范围规则，门诊病例编号由既有主体解析端口映射到实际 Encounter，主体不可确定时急性自报仍计缺项。门诊与住院评分面板直接读取待采信自报事实，不依赖活动专病包或诊断、检验项目行；门诊既有项目行在提交自报采信前从权威总账核对事实、出处与确切版本，两类入口共用事实实际主体的门诊、住院或患者级操作选择与缓存失效规则，采信后刷新当前工作面总账、提示与评分，重新打开保持服务端状态。

原位草稿用独立 `reportedFactReferences: [{ factId, sourceReference, sourceVersion }]`，保留原 FHIR `sourceReferences`。`clinical-proposal` 仅在医生 `adopt` 或直接修改视为采纳的 `edit` 事务中调用证据核验端口，只采信实际采纳条目的引用；患者、主体归属或写权失败、来源版本漂移均整体回滚。提出、预览、丢弃和未采纳不采信，`confirmStale` 不能放行漂移事实。草稿及医生采纳审计沿用 JSON 持久化，旧 JSON 仍可读，没有平行采信表或智能体采信工具。外院资料身份隔离与事实采信独立，草稿采纳不能放行身份待核对或冲突资料。

无当前就诊时，`evidence.patient.clinical-fact-verification.record` 为人类门诊／住院医生提供按确切来源期望版本的单独采信。患者主体编号必须等于患者编号；计划与闭环由 owning 模块通过证据模块定义的窄解析端口确认患者归属，未启用或无法解析拒绝。全部主体均要求请求级岗位和主体写权，患者可读不替代主体可写。所有自报采信路径都从权威事实核对实际患者与主体，并对事实原主体裁决写权；请求主体必须与事实主体一致，不能用同患者的可写患者主体、另一计划或闭环替代。取舍见[自报事实随草稿采纳采信](../decisions/implemented/architecture/2026-12-10-reported-facts-and-draft-adoption.md)。

### 纯数据专病包格式、三层叠覆与受控运行时

平台合同（`@clinmesh/contracts/guideline-topics`、`@clinmesh/contracts/order-set-templates`、`@clinmesh/contracts/disease-pack`、`@clinmesh/contracts/disease-pack-declarations` 与 `@clinmesh/contracts/disease-pack-operators`）对专题、科室与组套 ID 采用开放字符串标识，由统一 v2 制品格式（目录与单文件 `tar.gz` 归档形态完全一致，支持 `full` 与 `recognition` 两种类型：`manifest.json` 固定 `formatVersion: 2` 并含 `publisher`、`signingKeyId`、`platformVersionRange`、`operators` 及可选 `applicability` 适用条件、`relations` 包关系与 `exclusiveSlots` 独占槽位声明，`checksums.json` 登记所有 `data/*.json` 与已声明 `operators/*.js` 的 SHA-256，可选 `signature.json` 承载 Ed25519 签名，整包内容哈希 `contentHash = sha256(canonicalJson({ manifest, files }))` 且不向未声明新字段的历史 v2 清单补入默认值；除核心规则数据节外支持 `data/pre-visit-questions.json` 诊前中性追问、`data/follow-up-protocols.json` 随访方案、`data/summary-blocks.json` 只述态势的摘要积木与 `data/safety-declarations.json` 绑定包内知识主张引文锚点的安全声明）及 `clinical-evidence` 唯一的 `DiseasePackRegistry` 加载器校验并注册（未注册标识返回 `404`；药房组套、CDS 指南专题、目录与事实总账均经端口读取并按 `(packId, version, contentHash)` 缓存，不再保留第二套读盘加载器或进程级冻结快照；`clinical-evidence` 同步向 `ModuleHost` 注册跨模块只读端口 `DISEASE_PACK_DECLARATION_READ_PORT`（`DiseasePackDeclarationReadPort`），返回深度冻结的不可变 `DiseasePackDeclaration` 快照并提供基于制品自身词表同义词与事实概念码的确定性触发候选查询，零模型调用、零数据库写入，供后续随访、诊前、摘要与选包切片接入消费，取舍见[专病包声明新节与跨模块只读声明端口](../decisions/implemented/architecture/2026-12-09-disease-pack-declarations-and-read-port.md)）。安全读取器全程在内存中校验归档与目录，拒绝符号链接、硬链接、设备/FIFO、绝对路径、路径穿越、非 POSIX 盘符、非法 UTF-8、大小写冲突路径、未列入 `checksums.json` 的散落文件、重复路径、`operators/` 之外脚本、未声明算子、包内医院叠覆文件以及 4 MiB 单文件 / 32 MiB 解压总量 / 512 文件数 / 16 MiB 压缩包上限（返回 `422 PACK_ARCHIVE_REJECTED`）；强制核验全部文件与声明算子 SHA-256（不匹配或缺失返回 `422 PACK_SIGNATURE_INVALID`），校验通过后才允许命中按内容寻址的解析缓存；以严格分节 `.strict()` schema 校验、诊前问句中性防病名泄露校验（覆盖标题、识别卡病名与包内诊断类词表节点）、随访方案阶段存在性与采集/派生输入一致性校验、安全声明与包内知识主张锚点一致性校验及触发锚点 `anchors` 完备性校验替代字符串级正则代码扫描（保留运行态非 JSON 函数值拦截 `PACK_CODE_FORBIDDEN`、多余或非法字段与无法覆盖全部分支的触发器返回 `400 PACK_SCHEMA_INVALID`、版本化公式引用校验返回 `PACK_FORMULA_VERSION_NOT_FOUND`）；`builtin` 信任等级仅由服务端内置官方包发现入口授予，启用与启动降级通过独立投影态管理而不改写原制品 `manifest` 与 `contentHash`。公共层、病种包与医院适配层按“本地化映射与模板可替换、安全类条款（红线、禁止动作、有效期上限、触发条件与考卷门槛）只准收紧不准放宽”的规则合并三层配置，试图削弱安全限制时立即拒绝加载并指明越界字段（`HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN`）。

专病包运行时（`DiseasePackRuntimeService`）基于 `Clinical Fact Ledger` 自动求值跨时间、跨就诊结构化触发条件（显式指定比较时间戳字段）与诊疗阶段切换（阶段变化自动审计），并合并医生通过受审计 Command 提交的手动启停覆写（支持 `enabled` / `disabled` / `auto` 恢复自动，并向运行态条目透出可选 `manualOverrideNote`，仍不暴露操作人与时间）；针对包内声明的 `operators/*.js` 纯计算算子，`clinical-evidence` 提供 `executePackOperator` 宿主执行端口，在每次调用新建并销毁的无能力 QuickJS-WASM 沙箱中执行预编译字节码（裁剪时钟、随机数、动态求值、弱引用、性能计时、Promise 与 Proxy，不注入任何宿主函数；内存 16 MiB、栈 256 KiB、输入 JSON 上限 1 MiB、100 次中断回调确定性预算并辅以覆盖冷编译与执行全过程的 50 ms 墙钟兜底），宿主负责按白名单过滤可评分事实与确定性截取、派生仅含整岁年龄与性别的可选 `subject`、校验调用参数与输出 schema、仅用校验通过的制品字节摘要维护进程内 `id@version` 锁及故障降级（确定性失败立即禁用该包版本上的该算子，墙钟兜底超时连续 3 次禁用且任意非超时调用清零计数；单次输入超限仅拒绝本次调用、不禁用算子；降级状态为纯进程内只读字段 `degradation`，仅在目录与门诊/住院专病包只读查询中呈现，绝不进入启停命令响应、`command_receipt` 持久化回执或 `contentHash`）；指南固定引用校验在 `GuidelineCorpus` 内按 SQLite `(data_version, total_changes())` 缓存元数据、单遍完整性核验与页级段落并在任何库写入或篡改后即时失效，`ClinicalPromptCardService` 与 `KnowledgeSemanticService` 仅在单次请求生命周期内按 `(population, sourceId, version, sha256, page)` 去重调用而不跨请求缓存判定（详见[指南锚点分层缓存与专病包弹层非阻塞同步](../decisions/implemented/bug-fix/2026-12-04-disease-pack-verification-cache-and-popover.md)）；同时提供按任务声明过滤最小必要字段的只读任务视图（仅返回当前任务声明的关键项与次要项，隐藏无关护理与费用明细）、三档就绪门禁（`ready` / `missing-secondary` / `missing-critical`，其中被标为可疑、冲突或未核实的外院事实按缺项处理，缺关键项时直接拒绝关联治疗任务起草，仅缺次要项时允许带缺项批注起草）以及挂载在业务与 Agent 工具入口上的包工具白名单与禁止动作网关（越权调用返回 `403` 并记录 `AuditEvent`；详细取舍见[专病包格式、三层叠覆与受控运行时决策](../decisions/implemented/architecture/2026-11-24-disease-pack-format-and-runtime.md)）。

平台受信算子库 `@clinmesh/core/platform-operators` 与包算子共用 `PlatformOperatorInput` / `PlatformOperatorResult`。`executePackOperator` 不带包范围时解析平台算子，带包范围时优先执行该版本 `manifest.operators` 中匹配的代码声明，仅在没有匹配代码声明时解析 `formulaRefs`；同名同版本的平台公式不得替代候选代码。平台公式在宿主复用现有纯函数与公共编码映射，输入仍须经过相同的可评分过滤、规范化数值/单位映射、主体年龄/性别派生和参数校验；项目选择由核心统一拥有，并在宿主截取条数前执行。血脂计算优先按明确相同的 Specimen 编号配对 TC/HDL；原生检验缺少 Specimen 编号时沿用旧提取器的同一原始检验报告标本组，不以标签或相同时间代替配对证据，显式不同 Specimen 不合并；ASCVD 与 TIMI 从事实保留的原用药状态、疗程起止/时长和给发药关联解析降脂暴露；实际执行/供应优先于开方时间，取消处方及明确未执行的给发药记录不构成治疗，有限疗程与终态记录不无限延长，结束后沿用 28 天洗脱窗口。判断时点或最近血脂标本仍受暴露影响时，只选全部暴露窗口之外（含开始时点）的最新血脂及同标本配对作为未治疗基线；开始时间未知的有效暴露不推断基线，洗脱后重新测定的未治疗血脂可用于后续疗程。缺基线时沿用纯函数的缺项判断。已完成 PCI/CABG 的 Procedure 保留完成状态并映射既往冠脉血运重建与已知冠心病，供 ASCVD 二级预防及 TIMI 使用。公式声明清单由可执行算子定义生成，引用不存在的版本仍返回 `PACK_FORMULA_VERSION_NOT_FOUND`。通用 `trend-slope@1` 用 `itemCode` 与可选 `minPoints`（默认 2）选择多时点规范化数值，以生效时间做最小二乘，返回每年（365 天）斜率、单位和点数；点数不足、单位混用或零时间跨度返回 `unavailable/insufficient-input`。所有病灶对应结果在宿主返回前合并该患者截至 `asOf` 生效的人工定锚：同一观察对无论方向均由 `confirmed-same` / `distinct` 覆盖为 `same` / `different`，遗漏对补入，已撤销或取代的记录不用于其失效之后的判断；决定、取代与撤销边界统一使用 `@clinmesh/core/as-of-cutoff` 的纪元毫秒比较规则，接受的高精度 ISO 截止时间不会因数据库舍入提前采用新决定。定锚记录不传给算子，超过结果容量时整体不可用而不截掉医生决定。现有 CDS 消费点继续直接调用原纯函数，取舍见[平台算子与定锚优先决策](../decisions/implemented/architecture/2026-12-10-platform-operators-and-finding-anchor-priority.md)。

### 类型化考卷床旁事实

包考卷通过 `examSuite.riskFactDeclarations` 声明项目码、显示名、布尔／数值／枚举／文本类型及可选枚举或单位，病例 `riskFacts` 只接收匹配声明的标量、四态存在标记及前后就诊／相对日数；严格拒绝未声明项目、类型／枚举／单位失配、重复项目与额外字段，不接收旧专科风险对象、任意 JSON 或 SQL。声明与种子的项目码先共用床旁事实合同归一（含已有别名），再进行声明匹配、声明去重及同一就诊时点去重，物化后的项目身份与总账、评分器一致。考场在隔离临时库内生成床旁问卷记录，经通用床旁转录器和原有总账质量门禁计算事实；当前与前次就诊分别关联实际门诊病例或住院主体及 `clinical_request_context`，问卷和评分适配器共用业务主体编号，事实与 FHIR 观察保留对应 Encounter 引用。同一前次就诊的跨时点答案复用同一业务主体，前次风险记录不会写入当前就诊的评分记录。其受信读取适配器补齐声明显示名、单位、显式存在态与实际就诊引用，CDS 考场适配器复用临床模块自有映射将原风险概念接回现有评分器，不新增生产临床写操作或业务表。`unknown` 与 `not-asked` 只携带 null，不能充当阴性，也不能参与评分；未给出的项目不补正常值。制作语法见[专病包制作手册](../guides/disease-pack-authoring.md#类型化考卷风险事实)，取舍见[类型化考卷风险事实决策](../decisions/implemented/architecture/2026-12-10-typed-exam-risk-facts.md)。

### 包声明比较

包可在 `manifest.comparisons` 中声明两时点比较的项目编码、精确包算子引用与展示名；通用 `comparison` 结果携带前后事实编号、测量时间、规范化数值、共同单位与变化量，读接口 `comparisons` 包装另附包 ID、包版本、`contentHash`、算子版本及完整 `basedOnFactVersions`。编码映射和单位换算由总账统一拥有，内部比较复用当前就诊／住院已构建的主体总账（包含经医生采信的病例来源历史），同一次提示求值按判断时点复用比较准备阶段的总账与包激活摘要，历史与最新时点分别准备且不跨请求缓存；宿主按声明项目筛选后再按既有上限截取，并核验输出引用与输入数值一致。冠心病包在真实 QuickJS 中取最早合格 LDL-C 基线与最新复查，时间相同按事实编号排序，只有一个有效时点时不可用；未知、未问、撤回、未采信外院事实和不可比较单位均不能补足时点。`encounter-open` 与 `report-arrived` 共同消费包声明与类型化结果，前端在现有专病包弹层展示数值、变化和可展开来源；来源以可读包名、前后检验记录、测量时间及记录版本呈现，完整包／算子标识、内容哈希和资源引用保留在只读 API 供技术核对，不进入临床可见文案。报告修订触发当前与最新知识重看查询同步重取数值及事实版本；结果只归属声明包。比较不默认推断目标或达标，也不读取或覆盖医生签批目标。新比较优先于同标识陈旧卡，旧默认目标快照不重新进入当前展示；无结果或算子故障时保持其他提示可用。门诊与住院启停的历史持久回执允许原严格结构的 `followUpLdlSummary`（含 null），重放校验后移除该旧展示字段并返回当前 DTO，其余已提交结果及请求／审计标识保留，不重算、不改写原回执；未知字段及非法旧结构仍拒绝。取舍见[专病包比较合同决策](../decisions/implemented/architecture/2026-12-10-disease-pack-comparison-contract.md)。

### 确定性候选索引与纯查询

`DiseasePackDeclarationReadPort.findTriggerCandidates` 是候选查询入口，沿用 `context`、`scope`、概念码和主诉调用，并可接收受信的 `ClinicalFactLedger` 快照与判断时点 `asOf`。索引由触发锚点的概念码、编码前缀和制品自身同义词构成，只对命中包调用既有精确求值器；没有总账的文本／代码输入只形成 `candidate-only`，有总账时分别返回 `applicable`、`not-triggered` 或 `inapplicable`。顶层 `matchedTriggerIds` 保留召回锚点语义，精确命中在 `evaluation.matchedTriggerIds` 中，结果同时保留不可变包版本、内容哈希、原始召回码／主诉词、主体和规则对应的事实版本。任何结果都不授予入组、阶段、路径或套餐权限，不持久化候选状态。

声明范围提供方拥有启停和当前版本裁决，列表读取与候选索引共用同一提供方；未注入时沿用现行 `active` 全院语义，候选层不读取启用表或推断科室启用。索引按工作区、Epoch 和全院／科室范围分别保存，启停集合、版本、内容哈希或判断时点可用词表变化时替换该范围快照；在途调用和已返回结果继续持有旧快照。精确医院映射复用当前工作区／Epoch 的受信术语端口，只使用该时点已批准生效的 `exact` 关系，主诉不读取医院同义词或节点展示名。先按精确时间筛选映射，再投影给既有按日求值的规则引擎，避免同日审批／废止的时间精度丢失。总账与显式 `asOf` 不一致时拒绝求值，未知、未问、被取代、未来、不合格与未采信外院事实不作证据；数值与单位缺项不补值。查询不创建绑定、阶段或退出记录，不调用模型，也不改变原有 HTTP 查询审计及提示展示记录合同。制品清单、校验和与 `contentHash` 保持原样，取舍见[候选索引与不可变判定快照](../decisions/implemented/architecture/2026-12-11-disease-pack-candidate-index.md)。

### 概念词表映射门禁、知识主张发布与离线知识治理

平台以本院目录项、平台概念与国家/国际标准三层受控词表（`@clinmesh/contracts/concept-vocabulary` 与 `@clinmesh/core/concept-vocabulary`）统一药物与检验概念语义（药理分类统一定义为受控词表节点，并保留兼容导出；医院适配层可通过 `HospitalOverlay.conceptVocabulary` 挂载仅限叶节点的本院扩展词表并与公共层、病种包层共同完成三层确定性合并），显式声明 SKOS 四类映射关系（`exact`、`close`、`broader`、`narrower`）与四态复核生命周期（`proposed`、`reviewed`、`approved`、`deprecated`）。临床评分与第一层药事/肾功能安全红线仅放行 `approved + exact` 映射，`close`、`broader`、`narrower` 或未完成批准与已弃用映射一律给出结构化拒绝原因码，仅在检索召回场景使用已批准同义扩展；词表结构通过全平台只读入口 `catalog.concept-vocabulary.read` 对外查询（支持按 `hospitalId` 过滤叠加本院适配层词表）。

专病知识采用“专题导航 + 原子知识主张”双层结构（`@clinmesh/contracts/knowledge-claims` 与 `@clinmesh/core/knowledge-claims`），绑定结构化适用条件、概念编码与带来源 `sha256` 及页码定位的逐字引文锚点，并以九状态发布状态机（`imported` -> `draft` -> `concept-mapped` -> `auto-verified` -> `clinician-reviewed` -> `published`，以及 `rejected`、`superseded`、`retracted`）与不可变 `KnowledgeSnapshot` 版本快照管理生命周期：推进至 `clinician-reviewed` 或 `published` 强制核验已登记执业医生审核记录，自动校对态 `auto-verified` 仅以 `试用版` 展示并强制携带 `未经医生检查，仅用于仿真` 免责声明；门诊与住院只读操作（`doctor.case.disease-pack-knowledge.read` 与 `inpatient.disease-pack-knowledge.read`）支持按任意 `asOf` 截止时间重放历史生效快照及对比最新版差异，一旦底层指南来源撤回、段落失配或哈希变化，关联引文与主张立即判定为失活（`anchorValid: false`、`active: false`）并附带停用原因，不篡改既有快照历史。

离线知识治理流水线（`@clinmesh/contracts/knowledge-pipeline` 与 `@clinmesh/core/knowledge-pipeline`）限定以受控确定性模型流起草候选主张，并由结构化校验器强制执行五类拒收门禁（缺原文锚点 `CLAIM_ANCHOR_MISSING`、来源或哈希不匹配 `CLAIM_SOURCE_UNVERIFIED`、逐字引文失配 `CLAIM_QUOTE_MISMATCH`、超出锚点范围的未证实数值阈值或规格细节 `CLAIM_UNSUPPORTED_DETAIL`、未纳入受控词表的概念编码 `CLAIM_CONCEPT_UNMAPPED`）。合成测试指南必须明确标记 `SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL` 与不冒充真实临床指南声明；指南版本升级仅生成受影响专题、主张、规则与考题差异报告并将冲突推入专家仲裁队列，绝不自动改写既有已发布主张；映射降级时输出受影响包规则与主张评估报告，指南全文检索自动通过已批准精确同义词扩展召回，全平台临床运行时保持零在线写知识 Agent 工具或 CLI 命令（详细取舍见[概念词表、知识主张与离线治理流水线决策](../decisions/implemented/architecture/2026-11-25-concept-vocabulary-and-knowledge-claims.md)）。

### Agent 输出双轨评测、捏造单列与医生修改统计

针对 Agent 起草文书与临床建议的质量评测（`@clinmesh/contracts/agent-output-scorer` 与 `@clinmesh/core/agent-output-scorer`），平台基于指定 `asOf` 的患者 `Clinical Fact Ledger`（仅采信通过有效性及确定性核查放行 `eligibleForScoringAndRedLine: true` 的正式事实）与版本化专病任务评分量表执行正分命中与条件必答漏报双轨计分，并将三类临床捏造事实（引用总账中不存在的检验检查 `NONEXISTENT_LAB_OR_EXAM`、与总账正式数值或单位矛盾 `CONTRADICTORY_VALUE`、将未核实外院记录或高风险待确认事实当作已证实结论引用 `UNVERIFIED_EXTERNAL_USED_AS_FACT`）独立列于 `fabrications[]` 明细而不混入普通覆盖项；同时按字符级最长公共子序列统计医生最终定稿相对 Agent 草稿的逐字段 `addedChars`、`removedChars`、`editRatio` 及增删改汇总指标。

评测结果默认保持 `Agent 输出未评测` 状态徽标，受控流仿真评测强制携带仿真口径免责声明并确保零实时模型调用；任何请求以 `live-model` 模式运行评测却未提供绑定当次运行且明确授予许可凭证的请求，一律以 `403 LIVE_MODEL_SCORING_PERMISSION_REQUIRED` 硬性拒绝且不调用真实模型，离线与仿真评测接口归入受控排除路由列表而不暴露为在线临床 Agent Grant（详细取舍见[Agent 输出双轨评测与医生修改统计决策](../decisions/implemented/architecture/2026-11-25-agent-output-scorer.md)）。

公式的时间语义由共享输入规则拥有：CKD-EPI 与 Cockcroft-Gault 取本次就诊最新肌酐，后者取最新有体重的记录；GRACE 取入院年龄、首份心率/血压及肌酐；PRECISE-DAPT 取入院年龄、基线体重及术前肌酐/血常规。入院体征限入院后 6 小时、入院检验限 24 小时，且均不得晚于首次手术或实际给药；基线有手术时取术前首份，无手术时限入院后 24 小时，亦不得晚于首次给药。缺少合格首份时显式阻止最新值回退。肌钙蛋白保留首份结果及 6 小时内、治疗前的阳性复测；ST 段与 ACS 亚型取首份心电图及当前就诊诊断，STEMI 排除 TIMI UA/NSTEMI。编码前缀、次级编码、目录别名、临床显示名及否定文本共用核心匹配规则，已完成 PCI 的显示名同样建立 PRECISE-DAPT 适用性。ASCVD 保留事件聚类、发病年龄、90 天肾功能慢性证据与实际降压治疗，既往支架的 DAPT 适用性要求实际在用双联抗血小板药。宿主可用内部 `encounterId` 明确评分就诊，缺省选择判断时点已开始的最近就诊；事实的可选 `sourceContext` 按资源类型、编号及候选自身版本解析，保留该版就诊引用、原始编码、诊断状态、发病及原采样时间；心电图无版本导联引用只读取报告时点已存在的版本，更正报告按原标本排序。转录所需原生心电图内容按患者就诊批量读取，无报告时不查询。受信公式的主体上下文只携带派生年龄、时点、历史分类与入院/基线快照，不携带出生日期、姓名等身份字段；护理连续修订及已过当前有效期的历史测值仅用于原时点合格快照或慢性证据，不重新作为当前可评分值，其他质量、冲突、核实与截止时点门禁仍生效。包内沙箱保持原有主体年龄/性别输入。

### 统一时点提示卡、适应症黄牌、表型识别与考卷启用门禁

平台将全部专病引导收敛为纯数据驱动的统一 `Clinical Prompt Card` 管道（`@clinmesh/contracts/clinical-prompt-cards` 与 `@clinmesh/core/clinical-prompt-cards`，`ClinicalPromptCardService`），严格与医院 DRG 参考余量隔离，并在多包共病共存时保留来源包标识与风险标签并排呈现，不做平台侧自动取舍：

- **生命周期与动作上下文、异步报告回调及展示前安全过滤**：支持 `encounter-open`、`order-draft-select`、`order-sign`、`encounter-complete`、`discharge` 五个同步生命周期时点及报告到达/更正异步回调 `report-arrived`；专科提示使用 `timing: 'action'` 与严格 `actionContext: { actionId, contextKey }`，按包的 `data/clinical.json` 中 `actionContexts` 声明精确匹配平台已登记业务动作（包不能创建动作、路由或写权限），同结构用于风险标签、提示卡、忽略请求、查询缓存与审计。上下文缺失、错配、未登记、未声明或主体不符返回 `INVALID_INPUT`；PCI 上下文由冠心病包声明，现有 PCI 申请、同台转介入、选型及耗材确认入口由服务端绑定受信动作上下文，将原质控结果送入同一包提示求值、展示前安全过滤和快照链；保留原请求及报告引用，平台原业务 gate 和硬拦截独立于包启停。默认投递模式均为 `display`、记录完整未截断的 `basedOnFactVersions`（检验检查报告更正后旧卡片自动标为过期 `stale`，外部记录 `factId` 可直接用于事实核实）并支持整卡或按 `ruleOutItemId` 逐项受审计 `dismiss`（逐项忽略保持父卡 `active`，默认列表隐藏已忽略排雷项并在 `includeDismissed=true` 时连同 `dismissal` 一并回显）；提示卡上的 `suggestions` 与 `ruleOutItems` 同步附带目录 `catalogItemId`、`allowedIndicationCodes` 与精确匹配的 `reviewedService` 快照（或不可用原因 `catalogUnavailableReasonZh`），支持直接确认开具检查/检验；展示前经确定性安全过滤器拦截已确认药物过敏、硬红线禁忌、`forbiddenActions` 越权建议、已退役或未发布知识状态以及未核实外院事实（零模型调用、拦截明细不返回临床/Agent 通道并写 `AuditEvent`）。
- **历史责任记录与回执**：持久旧时点在读取时投影为动作上下文，保留卡片编号、忽略审计编号和责任引用。提示快照及安全审计表同时允许历史时点与通用动作标记，不重写历史 JSON 或审计链；旧格式忽略请求只通过共享 Command 的既有回执重放，缺回执时按当前 schema 拒绝。动作卡的新忽略请求必须明确携带 `timing: 'action'` 与完整匹配的上下文；从快照恢复的历史动作卡同样校验，拒绝时不改变忽略记录、提示快照或成功业务审计，共享 Command 保留失败尝试审计。HTTP 查询将 `actionContext` 编码为 JSON，CLI 嵌套输入使用 `--input @file`。取舍见[专科动作上下文与历史提示兼容](../decisions/implemented/architecture/2026-12-10-clinical-prompt-action-context.md)。
- **排雷清单、审计退出、混淆包鉴别、不适用边界与检查适应症黄牌**：`Clinical Fact Ledger` 纳入全部活跃非关闭 `ServiceRequest` 及门诊检验组合明细项以实时反映排雷清单与建议项目的 `ordered` 状态（未出报告 `ServiceRequest` 不满足 `resulted`、任务就绪检查或表型匹配）；包加载与考卷执行阶段强制校验每条 `ruleOutChecklist[].checkItems` 的 `requiredItemCodes` 被其评估 `condition` 覆盖；触发排查条件时展示排雷清单与缺项，`ruleOutItems` 附带声明式注释与条件提示 `noteZh`（如孕期 D-二聚体提示及冠心病高敏肌钙蛋白复测临床判断提醒）和最近一次部分/已完成结果摘要 `latestResult`（含 `count`、`requiredCount`、`valueText`、`abnormal`、`observedAt` 与 `summaryZh`）；`coronary-cad` 动态肌钙蛋白排查与退出仅采信高敏肌钙蛋白编码（`89579-7`/`2100404B`，[依据核验](../research/2026-11-30-troponin-rule-out-conventional-vs-hs.md)），两次采血间隔与胸痛发作时间条件保留为架构预留（冠脉 CTA/造影适应症与风险标签保持通用肌钙蛋白升高证据）；满足 `exitCriteria` 后落库 `disease_pack_exit_state`（迁移 `0130_pack-exit-state.sql`）发出单次退出总结并在后续全时机静默（支持显式人工开关重启）；同时激活互相声明 `confusablePacks` 的包时屏蔽冲突治疗并输出合并鉴别工作卡；命中妊娠/儿科/透析等 `inapplicablePopulations` 时仅保留排雷清单、缺项核对与“超出本包范围”边界卡；检查与手术医嘱经 `@clinmesh/core/indication-rules`（零 DRG 依赖）判定缺少资料待补或无适应症时弹出 `INVESTIGATION_WITHOUT_INDICATION` 黄牌并允许填写受控 `clinicalOverride` 后放行。
- **跨时间表型识别与非阻断识别包**：`recognition` 类型专病包（如 `familial-hypercholesterolemia`）声明 `diseaseNameZh` 与 `suggestedWorkupItems` 配合确定性跨时间表型匹配器（`@clinmesh/contracts/phenotype-matcher` 与 `@clinmesh/core/phenotype-matcher`）在 `encounter-open` 和 `report-arrived` 聚合多年度 `Clinical Fact Ledger` 证据输出非阻断识别卡、标准化疾病中文名与目录富化后的确认建议（`blockingTier: 'none'`、零模型调用，命中不适用人群如继发性高脂血症自动静默）。
- **无源码制品考卷与现有激活门禁**：管理员通过 `POST /api/his/v1/admin/disease-packs/exam/run`（CLI `clinmesh admin disease-packs exam-run`）按 `packId`、可选精确 `packVersion`、`packDir` 与判断时点 `asOf` 查询候选 v2 制品。考卷入口只信任重新校验后的字节快照，不读取源码、Git、冻结病例编号库或隐藏真值；每场从只含迁移 schema 与最小合成初始化的内存母版克隆独立数据库，关闭后不保留事实、回执或算子降级状态。包内 `operatorChecks` 必须覆盖每个声明算子，逐例经真实宿主过滤和 QuickJS 沙箱核对完整结果或 `insufficient-input`；错误结果、超时、非法输出及遗漏必需能力均不通过；住院案例要求 `expectedScoreFormulaIds` 而考场尚无对应评分能力时返回 `503 EXAM_SCORER_UNAVAILABLE`；声明 `triageVitals` 而考场尚不能为住院主体物化时返回 `503 EXAM_HARNESS_UNAVAILABLE`；类型化 `riskFacts` 通过通用床旁通路同时支持门诊与住院。能力缺失不允许通过率抵消，即使算子预期为 `insufficient-input` 也必须拒绝。算子故障不能声明成预期通过。公共陷阱使用平台合成夹具，完整保留七类陷阱及“不详不能当阴性”的第八项，不要求候选包自身拥有某种就绪任务或不适用声明。报告绑定 `artifacts` 中的版本和 `contentHash`、`gateVersion`、`generatedAt`、逐例结果及零模型调用，`checks` 明确区分实际执行、未运行和不适用；制品报告的仓库三项检查为 `not-run`，`migrationDiffCount`、`activePacksRegressionPassed` 为 `null`。本查询不安装、激活或写临床数据。构建产物的独立入口为 `node apps/server/dist/disease-pack-exam.js <v2目录或tar.gz> [asOf]`，只携带迁移、合成医院配置与生产依赖即可运行。

- **离线作者与只读信任边界**：独立作者入口 `pnpm disease-pack:author build/sign/verify/exam` 将声明的单文件 TypeScript 或 JavaScript 转为全局 `evaluate` 脚本，再经同一安全读取器生成 v2 校验清单与归档；编译不执行源码、解析导入或加载项目配置。签名仅离线读取 Ed25519 私钥，覆盖既有规范化清单与全部文件路径/SHA-256，保持历史可选字段和不含签名文件的内容哈希。运行时共用 `DiseasePackTrustStore` 与 `verifyDiseasePackSignature` 重新校验精确字节，按发布者/密钥编号选择只读公钥，严格校验签名算法、编号和 Base64 编码；不受信签名返回 `422 PACK_PUBLISHER_UNTRUSTED`，签名不符返回 `422 PACK_SIGNATURE_INVALID`，两者均不能降级；未签名只返回明确 `dev-unsigned`。公钥只来自互斥的服务端环境 JSON 或部署方本地只读配置文件，同发布者支持多把轮换密钥，重复、冲突与非法配置拒绝。`admin.disease-packs.trusted-publishers.list` 只向管理员返回公开摘要和指纹，运行时没有写密钥操作。构建/私钥签名/源码审计入口由源码依赖及生产产物门禁隔离，生产保留只读验签、考卷、QuickJS 及运行依赖。命令均输出结构化结果和确定失败退出码，不登记版本或启用；制作与配置分别见[制作手册](../guides/disease-pack-authoring.md#离线作者构建签名与校验)和[部署指南](../guides/deployment.md#专病包受信发布者配置)，理由见[作者工具与只读信任边界](../decisions/implemented/architecture/2026-12-10-disease-pack-authoring-and-trust.md)。
- **仓库扩展审计与冻结回归**：`pnpm disease-pack:check <pack-id>` 独立执行制品考卷、源码包 ID 扫描、官方算子锁和十例冻结基线实时对比；候选目录相对配置包根目录规范化并检查边界一次，考卷与仓库审计共享该次加载的注册表及候选字节快照，文件计数也取自该快照，不受工作目录同名制品或考卷期间目录替换影响；源码缺失、基线运行器缺失或任何漂移均不能判通过。仓库审计组件不进入运行时构建，生产产物门禁同时阻止源码扫描代码混入，并在隔离目录用真实构建产物验证正确、错误、超时和非法输出算子。原有 `POST /api/his/v1/admin/disease-packs/:packId/activate`（CLI `activate`）仍独立执行现有机器阈值、公共陷阱与既有激活包回归门禁，失败返回 `409 DSAP_EXAM_GATE_FAILED`。两个 HTTP 入口的 `packDir` 只接受随版本发布的 `apps/server/disease-packs/` 下已有目录（否则 `400 PACK_DIR_NOT_ALLOWED`）；`manifest.status` 为 `active` 的包在启动时考卷通过即生效，因此新包一律以 `draft` 发布、经审批卡启用。官方包算子实现哈希由仓内只追加锁文件 `data/manifests/disease-pack-operators.lock.json` 守卫：同一 `id@version` 永久对应唯一 SHA-256，修改实现未升级版本号或未追加登记锁记录时，仓库检查与生产产物门禁均拒绝。取舍见[制品考卷与仓库审计分离](../decisions/implemented/testing/2026-12-10-artifact-exam-and-repository-audit.md)，制作流程见[专病包制作手册](../guides/disease-pack-authoring.md)。
