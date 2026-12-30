---
name: clinmesh-inpatient
description: ClinMesh 住院登记、诊断、医嘱校对执行、发药给药、检查检验、转科交接、手术、出院结算和病案审核归档 CLI 与 DSH 页面工作流。用于登记员、负责门诊医生、住院医生、病区护士及病案、医保办、药师与收费岗位的住院事实读取与已授权操作。
---

# ClinMesh 住院

先读 [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md)。以受信岗位读取目录和住院事实；住院医生与病区护士只操作自己科室、病区。跨岗位写交接必须使用对应岗位在 `sandbox` 下的 `evaluation` Grant（或人类会话）。

## DSH 页面助手

先用 `clinmesh_read_current_context` 核对当前岗位、住院患者和环节。只使用当前页面发布的工具与绑定，工具名和输入由[页面 Tool 目录](../../../../packages/contracts/src/agent.ts)及其 schema 拥有。

| 工具 | 当前岗位与动作 |
| --- | --- |
| `clinmesh_select_inpatient_stage` | 切换当前岗位可读的住院环节 |
| `clinmesh_read_inpatient_surgeries` | 住院医生、病区护士或病案在手术或病案环节只读手术通知单六要素、一术一议知情同意书快照、术前核对、已实施操作、台内基数药与术中联动专科护理 |
| `clinmesh_read_inpatient_angiography_reports` | 住院医生、病区护士或病案在检查检验、手术或病案环节只读正式冠脉造影报告与多支生理学所见 |
| `clinmesh_read_inpatient_clinical_scores` | 住院医生、病区护士或病案在入院、医嘱、手术、出院或病案环节只读确定性临床评分与缺项 |
| `clinmesh_read_inpatient_guideline_topics` | 住院医生、病区护士或病案在医嘱、手术、出院或病案环节只读已核验指南专题原文与指标缺项 |
| `clinmesh_read_inpatient_clinical_quality` | 住院医生在医嘱、手术、出院或病案环节只读预检双层事中临床质控 |
| `clinmesh_read_inpatient_order_set_drafts` | 住院医生在医嘱、检查检验或手术环节只读按过敏、eGFR、护理体征与在用术前医嘱／在途检查预筛的组套候选草稿（含术后成套模板） |
| `clinmesh_prepare_verify_inpatient_order` | 病区护士在医嘱行准备校对，等本人确认 |
| `clinmesh_prepare_acknowledge_inpatient_report` | 住院医生准备当前报告已阅（含检验、功能检查与影像），等本人确认；影像须先实际显示 |
| `clinmesh_fill_inpatient_payment_draft` | 收费员填写出院补交，金额为整数分，最多三种不重复收款方式 |
| `clinmesh_preview_inpatient_payment` | 收费员预览当前出院补交，不收款 |
| `clinmesh_preview_inpatient_settlement` | 收费员预览结算，不结算 |

患者或环节变化后重新读取上下文。医嘱、报告或账目版本变化时重新准备，人工拒绝后保持拒绝结果。正式校对和已阅只由对应岗位在页面原位确认；给药、知情同意、收款及结算继续由人工办理，不用 CLI 代替页面审阅。回复使用岗位日常用语，医生按姓名、护士和收费员按床号；没有床号时使用当前可见姓名或门诊号，需要确认时指出页面上的按钮。页面恢复合同见[Agent 操作与反馈](../../../../docs/guides/agent-capabilities.md)。

## CLI 通用入口

住院临床与财务正式提交均以 `hisOperationCatalog` 的 `risk: 'high-risk-write'` 为唯一 `Clinical Risk Tier` 真源（覆盖住院登记/接诊/换床/互换床位、住院证开立、住院诊断确认、医嘱开立/校对/停嘱、发药/给药/护理执行/PRN、手术全链路与耗材/台内药记录及 PCI 选型/术前耗材清单确认、住院检查开立/送检/取消/已阅确认 `inpatient.investigation.acknowledge`、住院护理生命体征 `inpatient.vital-signs.record`、住院专病风险评估 `inpatient.risk-assessment.record`、住院床旁问答录入 `inpatient.bedside-questionnaire.record`、转科全链路、出院/出区/召回/清床/结算、病案提交/审核/归档、DRG 医保核定、费用冲正、全部住院收退款/结算后财务更正以及专病包手动启停 `inpatient.disease-packs.toggle` 与提示卡忽略 `inpatient.clinical-prompts.dismiss`），且住院全部 `mode: 'command'` 与 `mode: 'draft'` 写操作的 `identities` 均为 `['human']`：human mode CLI 执行任一 `high-risk-write` 命令须传 `--yes`（下方财务示例显式给出 `--yes`）；Agent mode CLI 仅限 `sandbox` 下的 `evaluation` Capability Grant 直接写入并省略 `--yes`（CLI 在发出业务 HTTP 请求前会读取受信上下文中的 `worldMode`、授权清单与 `purpose` 按固定顺序本地预检，世界不开放返回 `OPERATION_WORLD_NOT_ALLOWED`、清单外返回 `OPERATION_NOT_ALLOWED`、身份不符返回 `OPERATION_IDENTITY_NOT_ALLOWED`，均以退出码 `3` 拒绝并不发业务请求；服务端网关同样执行四步拦截，`assist` 授权签发或清单内写操作返回 `403 OPERATION_IDENTITY_NOT_ALLOWED`，清单外调用返回 `403 OPERATION_NOT_ALLOWED`，`evaluation` 令牌在 `live` 世界失效返回 `401 AGENT_TOKEN_INVALID`）；内置 Clinician Assistant 调用 `high-risk-write` 操作会自动 Park 挂起弹出人工确认卡片；可选代码执行默认关闭，管理员开启后仅允许编排只读查询（`mode: 'query'`），所有草稿、预检与写入操作均只允许模型直接调用。草稿保存（`save-*`）、收费/退款/医保预览（含 `inpatient.financial.{payment,refund,insurance}.preview`，`mode: 'preview'`，保留 `identities: ['agent', 'human']`）、费用推演/预留规划（`drg.reservation.*`、`material-estimate.request/cancel`）、术后待办交接、检查重试（`inpatient.investigation.retry`）与 PCI 资料准备保持 `risk: 'write'`（其中 `mode: 'command'` / `mode: 'draft'` 写操作同样仅限 `sandbox` 下的 `evaluation` 授权直接写入）。

```bash
clinmesh inpatient catalog
clinmesh inpatient list
clinmesh inpatient read --admission-id <admission-id>
clinmesh operations schema inpatient.admission.read
clinmesh operations schema inpatient.admission.register
```

判断欠费时读取住院概要的 `outstandingFen`：正数为当前尚应收整数分，0为当前无待收，`null` 表示资金或医保待确认；旧回执缺失该字段时刷新当前概要。待确认时先由收费员核对原尝试或医保来源，确认后再审阅收退款。`chargesFen` 与 `depositFen` 分别保留费用及预交金，不能相减作为当前欠费；首次结算及归档后仍以当前摘要核对后续更正，不把已归档解释为永远无欠费。完整资金明细继续按岗位授权读取。

默认环境为一个住院科、一个病区，住院医生与护士各一个默认岗位。目录的 `acceptingAdmissions=true` 表示可接收新的直接入院、转院登记或新签发住院证；旧病区仍可查询但不作为这些新意图的目标，错误为 `INPATIENT_WARD_UNAVAILABLE`。已签发住院证继续使用其原 `wardId`，不因目录的新入院标记而修改原目标；原岗位仍负责旧住院与转科任务，不能用显示去重或默认配置替代授权。

登记员先搜索合成患者，直接入院或转院时填写原受信 context 的 `expectedEpoch`、`patientId`、`patientVersion`、`admissionRoute`、`wardId`、整数分 `depositFen`。门诊转收使用负责门诊医生已开出的住院证，`admissionRoute=outpatient` 并传 `referralId`；住院证不可重复转收。每次住院分配独立住院号。零预交金不形成资金交易；正数预交金随登记原子入账。同一意图重试保留完整原输入（包括 `expectedEpoch`、患者和原预期版本）与同一幂等键，先查询原 Command receipt；新入院标记变化不改变原键重放合同。`expectedEpoch` 仅为事务前置断言，不能选择 Workspace 或 Epoch；场景已变化时原意图返回 `INPATIENT_EPOCH_CONFLICT`，核对原住院与费用事实后才能开始新意图。

`admission.json` 的直接入院示例；首次提交前用受信 context、患者及病区读取结果替换示例值，恢复原意图时保持原文件不变：

```json
{
  "expectedEpoch": "epoch-1",
  "patientId": "synthetic-patient",
  "patientVersion": "1",
  "admissionRoute": "direct",
  "wardId": "ward-general",
  "depositFen": 100000
}
```

```bash
clinmesh inpatient referrals
clinmesh inpatient register --input @admission.json --idempotency-key <key>
clinmesh inpatient refer --input @referral.json --idempotency-key <key>
```

住院证由负责门诊医生使用本次 `encounterId`、`encounterVersion`、目标 `wardId` 与 `reason` 开具。病区护士接诊和转床传 `admissionId`、当前 `encounterVersion` 与目录返回的 `bedId`；换床传两次住院的 ID 与版本。只允许同病区转床、换床，冲突时重新读取两次住院；不得改变幂等键盲重试。转科是单独工作流。

```bash
clinmesh inpatient receive --input @bed.json --idempotency-key <key>
clinmesh inpatient move-bed --input @bed.json --idempotency-key <key>
clinmesh inpatient swap-bed --input @swap.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.admission.receive --idempotency-key <key>
```

虚拟时间由场景控制人工推进，医院业务 Grant 不拥有时钟权限。床位费只在上海业务日午夜由场景推进触发，不由读取队列或真实时间流逝触发。

## 下游退回

护士本人经 `inpatient.order.return` 退回尚未校对执行的新医嘱；药师本人经 `inpatient.dispense.return` 在发药前退回已校对药嘱，必须同时核对医嘱版本与执行任务版本。三个本院退回操作（含门诊 `prescription.return`）都是 `command / write / human`，禁止全部 Agent Grant（包括 `sandbox evaluation`）。已发药或执行的医嘱不能退回。退回后医嘱进入 `returned` 终态，未执行任务取消，原签批组保持 `committed`，理由与来源在医生中栏显示。响应未知先查询原回执。

```bash
clinmesh inpatient return-order --input @order-return.json --idempotency-key <key>
clinmesh inpatient return-dispense --input @dispense-return.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.order.return --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.dispense.return --idempotency-key <key>
```

`order-return.json`：

```json
{
  "admissionId": "synthetic-admission",
  "orderId": "synthetic-order",
  "expectedOrderVersion": 1,
  "reason": "请核对剂量"
}
```

`dispense-return.json`：

```json
{
  "admissionId": "synthetic-admission",
  "orderId": "synthetic-order",
  "expectedOrderVersion": 2,
  "executionId": "synthetic-execution",
  "expectedExecutionVersion": 1,
  "reason": "发药前发现医嘱用量待核实"
}
```

医生按[门诊与住院共享的退回处理](../clinmesh-doctor/SKILL.md#下游退回处理)在新医嘱组显式填写 `returnSource` 后修改重签，或通过 `clinical-changeset.recover` 放弃。原组的 `return_resolution` 记录处理方式，`returnHistory` 保留被后续状态替换的已处理记录；失败或冻结组仍须先恢复。

## 诊断、医嘱与执行

管理员可读取 `pci-data`，核对固定版本的合成病例底稿、药耗、检验、编码、来源报价及合成补充后，用当前受信 `expectedEpoch` 准备首例资料。住院医生只读该资料。准备只补院内目录和基础库存，实际患者及就诊由正常业务另行建立；重复准备保留既有库存余额、明确价格与业务事实。

```bash
clinmesh inpatient pci-data
clinmesh inpatient prepare-pci-data --expected-epoch <epoch> --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.pci-data.prepare --idempotency-key <key>
```

`INPATIENT_PCI_EPOCH_CONFLICT` 要求核对当前场景后再决定新意图，不能为恢复原请求替换 Epoch；响应丢失先查原 Command receipt，保留原完整输入和幂等键。`groupingTarget` 是后续核验的目标病组，底稿及准备结果不表示已经实施手术、完成分组或产生模拟核定。

先读取本次住院的当前状态、正式诊断、医嘱和任务。住院医生按 [clinmesh-doctor 的 Reference 检索示例](../clinmesh-doctor/SKILL.md)检索已安装的完整诊断 Reference Catalog；确认时只提交目录 ID、主次、明确入院病情及备注，server 解析并冻结编码、版本、来源定位和当时 Release。目录不可用时保留显式合成院内目录，不把其修订号当作国家临床版本。

```bash
clinmesh inpatient catalog-search --kind medication --source hospital --page 1 --page-size 20
clinmesh inpatient catalog-search --kind laboratory --source reference --query 血常规 --page 1 --page-size 20
clinmesh inpatient clinical-catalog
clinmesh inpatient clinical --admission-id <admission-id>
clinmesh inpatient record-vital-signs --input @vital-signs.json --idempotency-key <key>
clinmesh inpatient monitoring ward --ward-id ward-general
clinmesh inpatient monitoring get --admission-id <admission-id>
clinmesh inpatient monitoring record-fluid-io --input @fluid-io.json --idempotency-key <key> --yes
clinmesh inpatient monitoring record-glucose --input @glucose.json --idempotency-key <key> --yes
clinmesh inpatient monitoring record-daily-care --input @daily-care.json --idempotency-key <key> --yes
clinmesh inpatient record-risk-assessment --input @inpatient-risk-assessment.json --idempotency-key <key>
clinmesh inpatient bedside-questionnaire get --admission-id <admission-id>
clinmesh inpatient bedside-questionnaire record --input @inpatient-bedside-questionnaire.json --idempotency-key <key>
clinmesh inpatient clinical-scores --admission-id <admission-id>
clinmesh inpatient clinical-fact-ledger --admission-id <admission-id> --as-of 2026-08-24T10:00:00+08:00
clinmesh inpatient clinical-fact-verification record --input @fact-verification.json --idempotency-key <key> --yes
clinmesh inpatient clinical-quality --admission-id <admission-id> --gate inpatient-discharge
clinmesh inpatient order-set-drafts --admission-id <admission-id> --template-id cin-perioperative-hydration
clinmesh inpatient order-set-drafts --admission-id <admission-id> --surgery-execution-id <execution-id>
clinmesh inpatient disease-packs list --admission-id <admission-id>
clinmesh inpatient disease-packs toggle --input @disease-pack-toggle.json --idempotency-key <key>
clinmesh inpatient disease-packs task-readiness --admission-id <admission-id> --pack-id <pack-id> --task-id <task-id>
clinmesh inpatient disease-packs task-facts --admission-id <admission-id> --pack-id <pack-id> --task-id <task-id>
clinmesh inpatient disease-packs authorize-tool --admission-id <admission-id> --pack-id <pack-id> --operation-id <tool-operation-id>
clinmesh inpatient disease-packs knowledge --admission-id <admission-id> --pack-id <pack-id> --as-of 2026-08-24T10:00:00+08:00 --recheck-latest
clinmesh inpatient confirm-diagnosis --input @diagnoses.json --idempotency-key <key>
clinmesh inpatient issue-order --input @order.json --idempotency-key <key>
clinmesh inpatient verify-order --input @verification.json --idempotency-key <key>
clinmesh inpatient request-stop-order --input @stop.json --idempotency-key <key>
clinmesh inpatient verify-stop-order --input @verification.json --idempotency-key <key>
clinmesh inpatient request-prn --input @prn.json --idempotency-key <key>
clinmesh inpatient dispense --input @dispense.json --idempotency-key <key>
clinmesh inpatient administer --input @execution.json --idempotency-key <key>
clinmesh inpatient complete-service --input @execution.json --idempotency-key <key>
clinmesh inpatient reverse-charge --input @reversal.json --idempotency-key <key>
```

`inpatient disease-packs toggle` 仅当前可写住院的人类医生可执行，不向助手授权。`expectedVersion` 传已读修订；`enabled` 本次采用，`disabled` 本次停用，`auto` 解除手工选择但保留锁版和递增修订，不影响患者长期入组。冲突后重新读取，响应丢失以原键恢复。

toggle 新写入必须传 `expectedVersion`（创建为 0），缺失或过期均返回 `PACK_BINDING_REV_CONFLICT`。历史未传修订的请求只可用原键和原输入恢复回执。

`inpatient bedside-questionnaire get` 返回的 `packMissing` 按已启用专病包汇总当前阶段还缺的床旁项（包 ID、包名、缺项数与缺项代码、中文名）；首份已签 12 导联心电图已有 ST 结论时 `st-segment-deviation` 不计缺项，与住院提示卡的缺项口径一致。开立前调用 `inpatient clinical-prompts get --admission-id <admission-id> --timing order-sign --catalog-item-id <item-id>` 可预检医嘱适应症，资料未齐返回不拦截的 `pendingIndications`、不满足条件返回带结构化 `indicationBasis`（`needZh`/`foundZh`/`judgementZh`）与 `ruleId` 的 `indication-alert` 卡片；`inpatient disease-packs authorize-tool` 在任务就绪处于缺次要项档时附带 `readinessAnnotations`；`inpatient disease-packs list` 在存在算子故障降级时以可选只读字段 `degradation` 呈现（进程内状态，不入库，也不进入 `inpatient disease-packs toggle` 写命令响应与持久回执）。

`catalog-search` 的 `kind` 为 `medication` 或 `laboratory`，`source` 为 `hospital` 或 `reference`；两来源分别分页，`pageSize` 最大 50。候选返回 `available`、`incomplete` 或 `inactive`，`missingFields` 列明缺项（可选只读 `packageInsert` 说明书摘要，仅用于参考，不计入缺项，也不进入医嘱或归档快照）。只用 `available` 返回的 `catalogItemId/catalogVersion` 开立；Reference ID、同名产品或不唯一映射不能替代院内身份。查询失败时保留失败原因并重新查询，空结果不表示加载成功前可自行补造项目。

每个文件使用受信读取结果的 `admissionId`。诊断确认传 `encounterVersion`、`expectedRevision` 与恰好一个 primary 的 `entries`；每项必须显式选择 `admissionCondition`（`1`有、`2`临床未确定、`3`情况不明、`4`无），输入顺序保存在正式确认中，不根据备注或日期推断病情；签发传当前 `encounterVersion`、`duration` 和受控 `selection`。药品选择含目录 ID/版本、医生本次填写的 `doseText`、`routeCode`、`frequencyCode`、每次 `doseQuantity`；数量以目录 `unit` 计，质量单位按明确的 `doseBasis` 换算为整数制剂数量，并受 `maxDoseQuantity` 约束。`doses` 是常用建议，未填写本次剂量由医嘱表单提示。单位或含量不明确时先补资料；合成本院适应症、组合、过敏、剂量、途径和频次不满足时不得换 ID 绕过。

`inpatient.order.issue` version 10 requires a controlled medication `routeCode` (`PO | IVGTT | IV | IM | IH | SL | TOP | INH` within the item's `allowedRouteCodes`, omitted on `kind="service"` orders) and accepts `QD | BID | TID | QN | PRN | ONCE`, optional medication `instructions` (e.g. hydration rate or PRN repeat limits from `order-set-drafts` `instructionsZh`), and optional `clinicalOverride`. ONCE 仅用于 `duration=temporary`；长期 QD/BID/TID/QN 分别按上海 08:00、08:00/20:00、08:00/14:00/20:00、22:00 排程。声明 `safety` 的药品按 ICD-10 前缀适应证、药理互斥（仅对 `signed`/`verified` 在执药嘱生效，已进入 `stop-requested` 待核停的术前医嘱不再阻断术后立即重开替代药嘱）及单次／单日极量审方，PRN 按每日最多四次校验，实际任务也受业务日四次及单日数量上限限制。按 `error.reason` 修正本次选择：`MEDICATION_COMBINATION_NOT_ALLOWED` 更换互斥药理类别，`MEDICATION_DIAGNOSIS_NOT_ALLOWED` 核对已确认诊断，`MEDICATION_ALLERGY_CONFLICT` 更换过敏冲突药品，`MEDICATION_DOSAGE_NOT_ALLOWED` 调整剂量／频次／数量，`MEDICATION_ROUTE_NOT_ALLOWED` 切换至目录 `allowedRouteCodes` 允许的给药途径，`MEDICATION_ONCE_REQUIRES_TEMPORARY` 改为临时或其他合法频次。此外，`inpatient clinical-quality` 提供 `inpatient-order`（需传 `--catalog-item-id`）、`inpatient-pci-plan`、`inpatient-discharge` 只读预检；`inpatient.order.issue`、`inpatient.investigation.issue`（支持可选 `clinicalOverride`）、`inpatient.surgery.request`（PCI 术式 v6）、`inpatient.pci-selection.confirm`（v3）、`inpatient.discharge.issue`（v2）与离院后 `inpatient.record.submit`（v3）在同一事务执行双层事中临床质控：第一层红线 `CLINICAL_QUALITY_RED_LINE`（如已证实 `eGFR < 30` 开二甲双胍／达格列净、明确过敏冲突、超极量、药理互斥叠加）附 `clinicalOverride` 仍硬性拒绝；第二层路径与指南偏离 `CLINICAL_QUALITY_ALERT`（如无近期血肌酐开肾排泄高危药 `RENAL_CREATININE_MISSING`、单纯病毒感染无细菌指征开抗菌药 `ANTIBIOTIC_WITHOUT_BACTERIAL_INDICATION`、无专病适应证依据开立特殊检查如冠脉 CTA／造影 `INVESTIGATION_WITHOUT_INDICATION`、造影示 `FFR > 0.80` 仍拟 PCI `PCI_NON_ISCHEMIC_LESION`、冠心病／PCI 出院漏开抗血小板或他汀长期医嘱 `DISCHARGE_ANTIPLATELET_MISSING`/`DISCHARGE_STATIN_MISSING`）未带合规 `clinicalOverride` 时返回 409，补齐临床依据或以新幂等键携带受控 `reasonCode`、`note` 与完整 `acknowledgedAlerts` 提交后原子落库并写入回执、审计与 Action Trace。保留原输入，重新读取权威目录和版本，不换身份绕过。病区护士或住院医生可用 `record-vital-signs`（`expectedRevision` 初次为 `0`，冲突返回 `INPATIENT_VITAL_SIGNS_CONFLICT`）录入心率、血压、呼吸、体温、血氧及可选体重身高，或用 `record-risk-assessment`（冲突返回 `INPATIENT_RISK_ASSESSMENT_CONFLICT`）录入床旁专病风险事实（`killipClass`、`cardiacArrestOnAdmission`、`anginaEpisodes24h`、`stSegmentDeviation`、`aspirinUsedLast7Days`、`smokingStatus`、`familyHistoryPrematureCad`、`knownCoronaryStenosisGe50`、`priorBleedingHistory`；未传字段保持原值或未记录），亦可用 `inpatient bedside-questionnaire get/record` 按激活专病包动态聚合去重清单读取与录入任意通用问答（未询问项目在总账中呈 `没问到` / `not-asked`）；`clinical-scores`、`guideline-topics`、`clinical-quality` 与 `order-set-drafts` 均附带所属专病包来源元数据（可选 `packId`、`packVersion`、`sourcePacks`）；`clinical-scores` 仅按已落库客观记录返回六项确定性算子与缺项 `missingInputs`。住院医生可用 `order-set-drafts`（operation v3，支持可选 `--surgery-execution-id` 按已完成手术编码自动匹配术后成套模板）按有效确认药物过敏、`ckd-epi-2021-egfr`、最新住院护理体征（心率、收缩压及最近一次已记录体重）及当前在执医嘱／在途医技预筛六套版本化专病组套（`chest-pain-stat-workup`、`cad-admission-baseline`、`cin-perioperative-hydration`、`cad-pci-secondary-prevention`、`pci-postop-standard`、`general-surgery-postop-standard`；药物候选带受控 `routeCode`，病房术后护理以 `kind="service"` 返回且不含 `routeCode`），已命中硬禁忌标为 `excluded`（优先于跳过），术前已在用同药／互斥药理类或存在在途未完成医技标为 `skipped`（`already-active-order` / `mutually-exclusive-active-order` / `in-flight-investigation`，计入 `counts.skipped`），体征、体重或肾功缺失时返回 `needs-review`（`pending-verification`）而不静默假定正常，调用本身不产生正式医嘱、检查申请或收费，候选经医生核对后通过既有 `issue-order` 或 `issue-investigation`（均可附 `surgeryExecutionId`）签发。`inpatient disease-packs knowledge` 按 `--as-of`（带时区偏移完整 ISO 时间戳，无对应时点快照返回 `404 KNOWLEDGE_SNAPSHOT_NOT_FOUND`）、`--include-retired` 与 `--recheck-latest` 读取住院专病知识快照，未签审态（`auto-verified`）显式标为 `试用版` 并强制携带 `未经医生审核` 状态提示，来源撤回或锚点失配即停用。

`inpatient-bedside-questionnaire.json` 不详合成示例（用受信住院和版本替换占位值）：

```json
{
  "admissionId": "<admission-id>",
  "encounterVersion": "1",
  "expectedRevision": 0,
  "answers": [
    { "code": "smoking-status", "presence": "unknown" },
    { "code": "angina-episodes-24h", "presence": "unknown" }
  ]
}
```

已问但答不清用 `presence: "unknown"`，不携带布尔、数值或文本答案；原始回答文字保留在原出处。省略标记且答案为空仍为 `not-asked`（尚未询问），明确“否”为 `absent`，数值 0 保留其概念语义。不详覆盖旧已知值；清空和补录均产生修订。`inpatient record-risk-assessment` 也可通过 `questionnaireAnswers` 传同类答案，计算字段为 null；未知与未问在医生核验后仍不参与评分或红线，总账 `unknownCount` 单独统计不详。`packMissing.missingItems[].presence` 区分未问与不详。明确答案须匹配旧风险概念的类型、枚举与数值范围，且仅携带一个非空值；如吸烟状态用 `textValue`，不能用布尔值。矛盾、类型或取值错误均返回 `INVALID_INPUT`，整次写入不改变原事实；核对输入后沿用当前确认、幂等键与冲突恢复流程。

`vital-signs.json` 与 `inpatient-risk-assessment.json` 合成示例（`priorBleedingHistory` 取 `"spontaneous" | "non-spontaneous" | "negative"`，仅自发性出血计入 PRECISE-DAPT 出血史，外伤或手术出血填 `"non-spontaneous"`）：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "1",
  "expectedRevision": 0,
  "temperatureC": 36.8,
  "pulseBpm": 82,
  "respirationBpm": 18,
  "oxygenSaturationPct": 98,
  "bloodPressure": { "systolicMmHg": 132, "diastolicMmHg": 80 },
  "weightKg": 72,
  "heightCm": 170
}
```

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "1",
  "expectedRevision": 0,
  "fields": {
    "killipClass": "II",
    "cardiacArrestOnAdmission": false,
    "familyHistoryPrematureCad": false,
    "knownCoronaryStenosisGe50": false,
    "priorBleedingHistory": "negative",
    "smokingStatus": "former"
  }
}
```

`order.json` 合成示例；实际使用本次受信目录和住院版本：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "1",
  "duration": "temporary",
  "selection": { "kind": "medication", "catalogItemId": "medication-amlodipine", "catalogVersion": 1, "doseText": "5 mg", "doseQuantity": 1, "frequencyCode": "ONCE", "routeCode": "PO" }
}
```

`diagnoses.json` 合成示例；医生须按本次患者实际判断明确填写入院病情，并以受信读取的住院和版本替换示例值：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "expectedRevision": 0,
  "entries": [{
    "catalogItemId": "nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I10.x09",
    "role": "primary",
    "admissionCondition": "1"
  }]
}
```

校对及停嘱传 `orderId`、`expectedOrderVersion`；医生申请停嘱还需 `reason`。首日只生成护士校对时尚未过去的班次时点；临时医嘱一次执行，PRN仅由护士按已校对医嘱和理由显式请求，时钟推进不自动执行PRN。班次是本院仿真策略，不代表全国统一用药时间。

医生停嘱与护士核停分别选择和确认；共同理由允许逐项覆盖，确认前核对每项最终理由。`clinical`、`pharmacy-read` 及医嘱相关回执的 `stopReason` 仅返回该医嘱停嘱事务明确标记的理由；历史缺失时回查原记录，不把任意 `note` 当作停嘱理由。旧回执可以缺失该字段，恢复先查原 receipt，不为补理由重新申请停嘱。页面集中操作最多20条，逐项沿用原 Command 与幂等键；结果不明暂停后续，恢复原项后重新审阅余项，不提供跨岗或混合动作批次。

```bash
clinmesh operations schema inpatient.clinical.read
clinmesh operations schema inpatient.order.request-stop
clinmesh operations schema inpatient.order.verify-stop
```

药师使用独立药房清单与详情；这些响应只含药嘱、执行单、相关批次、实际发药与有效药物过敏风险，不含诊断备注、服务医嘱、预交金或账目。旧 `catalog/list/read/clinical-catalog/clinical` 不授权药师。收费员从 `charges` 读取真实项目标签、逐项金额、冲正关联、净额和财务状态，不能读取 `clinical`。

```bash
clinmesh inpatient pharmacy-list
clinmesh inpatient pharmacy-read --admission-id <admission-id>
clinmesh inpatient charges --admission-id <admission-id>
clinmesh command receipt get --operation-id inpatient.execution.dispense --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.charge.reverse --idempotency-key <key>
```

发药结果及其 receipt 使用与 `pharmacy-read` 相同的窄 `data`；冲正结果及其 receipt 使用与 `charges` 相同的窄 `data`。receipt 仍绑定原岗位、操作者、Grant 和原幂等键，不能用其他岗位恢复。

药师按实际执行单发药，传 `executionId`、`expectedExecutionVersion` 和各 `lotId/expectedVersion/quantity`；合计必须等于一次执行所需数量。server 原子扣共享库存并形成 MedicationDispense；护士给药仍要单独提交执行单 ID与版本，形成引用医嘱和实际发药的 MedicationAdministration。未校对、未发药或尚未到期不能给药。通用服务完成只覆盖目录声明的健康教育，不替代检验或影像执行。

停嘱申请立即冻结新的任务、发药与给药；护士核停将尚未执行及已发未给的任务明确取消，保留历史发药、给药、费用与库存，不自动退药。收费员冲正传原 `chargeId`、`expectedChargeVersion` 与理由；反向账项关联原费用，不能传任意金额，已结算、已冲正或对冲正再冲正均拒绝。结果未知时先查询原 operation 的 receipt，保持原完整输入及原幂等键，不因刷新得到新版本而重写旧意图。

## PCI 参数确认与候选依据

```bash
clinmesh inpatient pci-selection --admission-id <admission-id>
clinmesh inpatient confirm-pci-selection --input @pci-selection.json --idempotency-key <key>
clinmesh inpatient save-pci-selection --input @pci-selection-draft.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.pci-selection.confirm --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.pci-selection.save --idempotency-key <key>
```

医生在本次住院确认 `admissionId/expectedVersion/parameters`，首次版本为0；修改使用当前 `confirmation.version`。`parameters` 包含治疗方向 `treatmentPlan`、靶部位 `targetSite`、可选本次有效 `requestId`、`measurements`、`plannedQuantities` 及医生认可的具体 `approvedMaterialIds`。测量分别保存 `kind/object/site/value/unit/method` 和 `source.reference/version/note/synthetic`；缺少测量保留空数组，未知数值或单位为null，不能由耗材规格倒推。数量逐类保存 `category/quantity/basis`，不从DRG差额推算。

读取返回当前确认和历史版本，以及本院实际安装的候选、产品版本、合成适用／兼容依据、独立数量计划、预计收费和 `missing`；`measurementCompatible` 独立表示测量与规格是否相容，不把数量缺项解释为测量不符。仅 `eligibility=valid` 可作为后续建议输入；其他状态为 `incomplete/inapplicable/unavailable`，来源价格不能证明临床适用。当前依据仅支持明确标识的有限单病变合成仿真，不是真实器械IFU或临床金标准。本步骤不调用模型、不完成手术、不产生费用。结果未知时保持原输入、原版本及原key，先查询原receipt。

报告带入的 `drafts` 按 `requestId` 归属计划，仅在正式造影报告包含 `targetSite` 或 QCA `measurements` 时自动生成（纯诊断性多支造影／阴性 FFR 无 QCA 测量时不生成空草稿）；编辑时先读取当前草稿，完整保留未改字段及测量来源，用其 `version` 作为 `expectedDraftVersion`。服务端对照原报告核实每条测量来源；对象、部位、值、单位或方法修改后标为人工修订，原报告绑定仍保留，不能把修改值当作报告原值。`save-pci-selection` 仅保存工作稿，正式认可与预留由整批清单确认完成。`pci-selection-draft.json` 以下仅示意缺项草稿形状；实际保存使用本次读回并由医生编辑的完整 `parameters`，不以示例空数组清除已有报告测量：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-pci-request",
  "expectedDraftVersion": 1,
  "parameters": {
    "requestId": "synthetic-pci-request",
    "treatmentPlan": "合成PCI计划",
    "targetSite": null,
    "measurements": [],
    "plannedQuantities": [],
    "approvedMaterialIds": []
  }
}
```

## 循证指南专题

`inpatient guideline-topics` 同步读取本次住院在任一已注册 `Guideline Topic`（`acute-chest-pain-acs`、`coronary-revascularization-indication`、`pci-stent`、`contrast-kidney-hydration`、`cad-dapt-and-secondary-prevention`、`t2dm-renal-medication`）下经 SHA-256、物理页码与片段完整性核验的原文段落、限定语及当前患者客观指标与缺项，零模型请求；来源不可用、人群隔离、片段残缺或超出 48 KiB 预算时明确降级为 `unavailable` 并给出 `degradedReason`。

```bash
clinmesh inpatient guideline-topics --admission-id <admission-id> --topic-id contrast-kidney-hydration
clinmesh inpatient clinical-prompts get --admission-id <admission-id> --timing encounter-open
clinmesh inpatient clinical-prompts get --input @inpatient-action-prompts.json
clinmesh inpatient clinical-prompts dismiss --input @inpatient-clinical-prompt-dismiss.json --idempotency-key <key>
```

`inpatient-action-prompts.json` 专科动作上下文示例：

```json
{
  "admissionId": "synthetic-admission",
  "timing": "action",
  "actionContext": {
    "actionId": "inpatient.pci-selection.confirm",
    "contextKey": "pci-plan"
  }
}
```

专科提示使用 `timing=action` 与包声明的 `actionContext`（已登记 `actionId` 和精确 `contextKey`），HTTP 查询将该对象编码为 JSON；普通生命周期仍使用 `encounter-open`、`order-draft-select`、`order-sign`、`encounter-complete`、`discharge`、`report-arrived`。未登记动作、错主体、未声明或不匹配上下文返回 `INVALID_INPUT`；上下文不授予写权限。PCI 业务质控 gate 与硬拦截不受包启停影响。忽略动作卡时携带同一上下文；历史卡和审计保留原引用，旧 `pci-plan` 写请求仅可用原幂等键恢复已有回执，不能发起新写入。

`disease-packs list` 的 `comparisons` 与 `clinical-prompts get` 在 `encounter-open` / `report-arrived` 返回的 `longitudinalComparison.operatorResult` 是包声明驱动的通用 `comparison`：核对 `baseline` / `latest` 的数值、测量时间、共同 `unit` 与 `delta`，并保留包/包版本、`contentHash`、算子版本及 `basedOnFactVersions`。无声明、有效时点不足、单位不可比较或算子故障时不产出比较；仅展示数值与变化，不推断目标或达标，不覆盖医生签批目标。

`clinical-prompts dismiss` 按提示卡风险分层校验并支持可选字段 `ruleOutItemId`（按单条排雷清单项忽略并保持父提示卡处于 `active` 状态，需在 `includeDismissed=true` 下查看已忽略项详情）以及乐观并发字段 `expectedAuditId`（已忽略项再次覆盖须传入当前 `auditId`，否则返回 `409`）：对非阻断 `recognition` 识别提示卡可省略 `reasonCode`/`note` 一键轻量忽略（服务端自动归并默认审计记录 `clinical-judgement` / `已阅识别提示，本次暂不处理`），其余提示卡类别及按 `ruleOutItemId` 逐项忽略仍须提供受控 `reasonCode` 与至少 4 字 `note`（缺失返回 `400 INVALID_INPUT`）；`clinical-prompts get` 仅返回拦截审计计数 `blockedAuditCount`（不回传被拦截卡名或详情），低危免检评分卡通过 `skippableItemCodes` 结构化声明可免检项目编码，且 `ruleOutItems` 携带可选声明/条件提示 `noteZh` 及最近一次部分或已完成结果摘要 `latestResult`（含数值、正常/异常与时间）。

## 单次耗材预计、工作稿与整批确认

保存支持的冠脉造影／PCI 手术计划时，server 在同一事务留下单次预计意图，无需开启住院跟进。先读取 `material-estimates`，复用服务端结果与工作稿；查询本身不派发模型。历史计划列在 `unprepared`，由医生显式 `request-material-estimate` 补建，`expectedVersion=0`；已有预计重新生成时使用当前预计版本、计划版本及 `basisFingerprint`。

```bash
clinmesh inpatient material-estimates --admission-id <admission-id>
clinmesh inpatient request-material-estimate --input @material-estimate-request.json --idempotency-key <key>
clinmesh inpatient cancel-material-estimate --input @material-estimate-cancel.json --idempotency-key <key>
clinmesh inpatient save-material-estimate --input @material-estimate-draft.json --idempotency-key <key>
clinmesh inpatient confirm-material-estimate --input @material-estimate-confirm.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.material-estimate.request --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.material-estimate.cancel --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.material-estimate.save --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.material-estimate.confirm --idempotency-key <key>
```

`queued/running` 等待原尝试；`incomplete` 先核对 `missing`，补齐真实缺项后自动待办可继续准备。PCI 可采用本次计划正式造影报告带入的 `pciSelection.drafts`，参数完整后无需先确认选型即可起草；整批确认在同一 Command 内确认选型、清单与预留。无报告时沿用人工参数确认路径，测量和独立数量依据缺失时由医生核实。造影采用独立的有限合成方案；具体支持范围见[单次预计合同](../../../../docs/architecture/clinical-workflows.md#手术计划的单次耗材预计)。`blocked/failed` 读取 `failureCode`，未配置或不记账的模型会在派发前阻断；`unknown` 保留原尝试，先核查原结果，不能换 key 重新预计。`stale/cancelled` 保留历史，核对当前计划、依据和授权后再决定新意图。模型失败或缺参数不阻止正常手术工作流。

第一份有效分析仅在尚无工作稿时初始化 `draft`。医生修改通过 `save-material-estimate` 保存到服务端，使用预计 `expectedVersion`、`expectedDraftRevision` 和当前 `expectedBasisFingerprint`；首次工作稿修订为0。刷新或同库重启后继续读取该稿。显式重新预计保留手改稿，新分析放在 `candidateItems`；医生审阅后以新 `analysisId` 保存采用，晚到结果不覆盖工作稿。人工准备时 `analysisId=null`，确认仍逐项核对当前候选的适用、兼容、目录版本与独立数量依据。

`save-material-estimate` v2 在同一事务内按当前人工稿重采费用依据。保存成功后，新意图使用返回的工作稿修订、`basisFingerprint` 和 `analysisId`；金额变化时原分析关联清空，旧费用文字不作为当前说明，人工稿仍可核对确认。清单确认后读取真实剩余预留，释放或实际使用后不再按原候选重复计价。结果未知时仍先用原输入及原 key 查回执，不能把新指纹写入尚未查明的旧意图。

以下文件是独立合成形状示例。首次提交前，将 ID、版本及示例 hash 换成当前受信读取结果；各示例版本不能作为临床默认值。恢复已提交意图时保留其原文件与原 key。

`material-estimate-request.json`，为 `unprepared` 计划补建预计：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-request",
  "expectedRequestVersion": 1,
  "expectedVersion": 0,
  "expectedBasisFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

`material-estimate-cancel.json`，取消当前预计并保留原尝试和工作稿：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-request",
  "expectedRequestVersion": 1,
  "expectedVersion": 1,
  "expectedBasisFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

`material-estimate-draft.json`，正式计划为 `88.5600` 且当前候选已核验两根合成造影导管时的人工稿：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-request",
  "expectedVersion": 1,
  "expectedDraftRevision": 0,
  "expectedBasisFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "analysisId": null,
  "items": [{ "materialId": "hospital-material-catheter", "catalogVersion": 1, "quantity": 2, "reason": "已核对本次合成双导管造影方案" }],
  "note": "合成医生人工核对稿"
}
```

确认前重新读取 `material-estimates`、`surgeries`、住院概要和 `drg-reservations`，核对同计划全部活动预留及其版本。将同一次预留读取响应中 `reservationSets` 对应 `requestId` 的 `fingerprint` 原样作为 `expectedReservationFingerprint`；无活动预留时也使用该计划的空集合指纹，不自行计算或逐项回传旧记录。已开始手术或存在已消耗的预留时转入实际用量工作流。服务端在一个 Command 中核对并替代完整原清单，同时保存确认关系与不可变术前清单快照，任一项失败整批回滚。用 `confirmedRevision/reservationIds` 回查预留，用返回的 `planBasis` 核对本手术的确认来源、有效引用与历史原数量；预留消耗或释放后仍保留原确认依据。术前重新确认追加带 `supersedes` 的版本，术中／术后编辑或实际更正不改写原确认。同修订重复确认返回 `INPATIENT_ESTIMATE_ALREADY_CONFIRMED`。`stale/cancelled/unknown/queued/running` 不能确认；`incomplete/blocked/failed` 仅在人工保存的每项均独立核验有效且数量符合当前依据时可确认。确认不创建持续跟进或模型请求；预计、工作稿与预留均不产生实际使用、库存移动或正式费用。单项或手工整批预留只表达预算，不成为术前确认清单。

`material-estimate-confirm.json`，首次确认且同计划无活动预留：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-request",
  "expectedVersion": 1,
  "expectedDraftRevision": 1,
  "expectedBasisFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "expectedRequestVersion": 1,
  "encounterVersion": "2",
  "expectedReservationFingerprint": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "reason": "医生已核对合成预计清单与当前依据"
}
```

同计划的手工整批预留调整使用下面的独立入口，逐项核对当前目录和原预留，原样提交同次读取中该计划的集合指纹；`items=[]` 表示明确释放该已审阅集合的全部原预留。该入口与预计确认复用同一事务内替代模块，保留其他计划及未绑定预留。

```bash
clinmesh inpatient replace-material-reservations --input @material-reservations.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.drg.reservation.replace-batch --idempotency-key <key>
```

`material-reservations.json`：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-request",
  "expectedRequestVersion": 1,
  "encounterVersion": "2",
  "items": [{ "materialId": "hospital-material-catheter", "catalogVersion": 1, "quantity": 2, "reason": "已核对合成造影方案与当前目录" }],
  "expectedReservationFingerprint": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "reason": "医生明确替代本计划全部原预留"
}
```

`INPATIENT_ESTIMATE_CONFLICT` 表示预计、工作稿、计划或依据已变化，重新读取差异并由医生审阅；`INPATIENT_RESERVATION_CONFLICT` 表示预留集合已变化或存在部分使用，重新读取并核对变化，不静默换用新指纹重试；`INPATIENT_DRG_PLAN_UNSUPPORTED` 要求核实候选及数量依据。响应丢失先查对应 operation 的原 receipt，保留原完整输入（包括原集合指纹）和原幂等键。

## 手术计划、准备与实际实施

```bash
clinmesh inpatient surgery-catalog
clinmesh inpatient surgeries --admission-id <admission-id>
clinmesh inpatient angiography-reports --admission-id <admission-id>
clinmesh inpatient request-surgery --input @surgery-request.json --idempotency-key <key>
clinmesh inpatient check-surgery-preop --input @surgery-preparation.json --idempotency-key <key>
clinmesh inpatient confirm-surgery-consent --input @surgery-consent.json --idempotency-key <key>
clinmesh inpatient start-surgery --input @surgery-start.json --idempotency-key <key>
clinmesh inpatient record-surgery-material --input @surgery-material.json --idempotency-key <key>
clinmesh inpatient record-surgery-medication --input @surgery-medication.json --idempotency-key <key>
clinmesh inpatient supplement-surgery-material --input @surgery-material-addendum.json --idempotency-key <key>
clinmesh inpatient correct-surgery-material --input @surgery-correction.json --idempotency-key <key>
clinmesh inpatient preview-surgery-completion --input @surgery-final-review.json
clinmesh inpatient complete-surgery --input @surgery-complete.json --idempotency-key <key>
clinmesh inpatient execute-surgery --input @surgery-execution.json --idempotency-key <key>
clinmesh inpatient convert-surgery-to-pci --input @surgery-convert-to-pci.json --idempotency-key <key>
clinmesh inpatient finalize-surgery-standby --input @surgery-finalize-standby.json --idempotency-key <key>
clinmesh inpatient cancel-surgery --input @surgery-preparation.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.surgery.record-medication --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.surgery.convert-to-pci --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.surgery.finalize-standby --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.surgery.execute --idempotency-key <key>
```

住院医生申请（`request-surgery`，operation v6）传本次 `admissionId/encounterVersion`、受控 `surgeryType`（`elective | semi-elective | emergency | day-surgery`）、目录 `procedureId/catalogVersion`、不早于当前虚拟时间的 `plannedFor`、院内手术地点 `locationId`（`location-catheterization-lab | location-operating-center | location-endoscopy-suite | location-outpatient-or`，由 `surgery-catalog` 返回）、本院有效临床医师 `surgeonPractitionerId`（及可选不与主刀重名的 `assistantPractitionerId`）、受控 `anesthesiaMethod`（`local-infiltration | local-sedation | general | neuraxial | nerve-block`）、必填术前医嘱停续策略 `preopOrderPolicy`（`continue-active` 术后延续术前在执医嘱，如局麻冠脉介入；`stop-on-completion` 术后自动申请停用术前长期医嘱，如全麻普外手术）、冠脉造影（`88.5500`／`88.5600`）可选布尔 `standbyAdHocPci`（备选同台介入治疗，非造影术式传 `true` 返回 `INPATIENT_SURGERY_STANDBY_PCI_UNSUPPORTED`）和 `reason`（PCI 术式可附 `clinicalOverride`）。计划创建包含 `priority`、`category`、`location`、`performer` 与参数化 `orderDetail`（含 `anesthesia-method`、`preop-order-policy` 及可选 `standby-ad-hoc-pci` 标记）的 FHIR R5 `ServiceRequest`，不产生已实施事实或费用，场景推进也不自动执行。勾选 `standbyAdHocPci=true` 的冠脉造影申请，在 `confirm-surgery-consent` 时自动采用联合模板 `coronary-angiography-ad-hoc-pci`（《冠状动脉造影及必要时同台经皮冠状动脉介入治疗（PCI）知情同意书》）；第一阶段造影完成后申请进入 `standby-pci` 状态（仍阻断出院、转科与病案归档，且不提前执行 `stop-on-completion` 停嘱），不重复收取第二份术前核对或二次知情同意。目录是临床版 ICD-9-CM-3 工作表3.0的固定八条来源摘录，保留前导零、点和扩展后缀、类别、项目摘录Release与来源定位；不是全量、最新版或医保版目录。院内收费ID与临床分类码分开，价格明确为合成演示价，不得将分类编码当成收费项目ID提交。

`surgery-request.json` 合成示例；首次提交前以本次受信读取的住院版本、术式与本院临床医师替换示例值：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "surgeryType": "elective",
  "procedureId": "hospital-surgery-3",
  "catalogVersion": 1,
  "plannedFor": "2026-08-25T09:00:00+08:00",
  "locationId": "location-catheterization-lab",
  "surgeonPractitionerId": "practitioner-inpatient-doctor",
  "assistantPractitionerId": "practitioner-surgeon-attending",
  "anesthesiaMethod": "local-infiltration",
  "preopOrderPolicy": "continue-active",
  "reason": "冠脉造影证实前降支重度缺血狭窄，拟行药物洗脱支架置入"
}
```

`surgery-catalog`（operation v4）除 `procedures` 外还返回当前可用手术地点 `locations`、有效临床手术医师 `practitioners`、导管室／手术室台内基数药 `baseStockMedications`（如盐酸利多卡因注射液、碘海醇注射液、肝素钠注射液、硝酸甘油片、0.9%氯化钠注射液，带受控途径、剂量基底与合成说明书摘要）、台内常用药一键套餐 `medicationPackages`（`catheterization-contrast-anticoagulation`、`catheterization-local-anesthesia-vasodilator`、`general-surgery-perioperative-fluid`，未安装项目如未执行 `prepare-pci-data` 前的碘海醇显式返回 `available=false, unavailableReason="not-installed"`）、术中专科护理自动绑定 `nursingBindings`（冠脉造影／PTCA／球囊／PCI 支架绑定 `术中介入专科护理`，腹腔镜胆囊切除绑定 `术中手术室专科护理`）及 `materials`（保留原合成材料及231条心血管参考记录）。新增耗材项的 `reference` 包含来源、原字段、地区与期限、单位/规格缺项；`reference.priceFen` 为表内中选价，`baseSupplyPriceFen` 为独立的基准品拟供应价，不替代中选价。只有带 `chargeDefinition` 的条目可用于实际实施：52条明确单位的记录按表内中选价制定合成本院演示价；`unavailableReason=unit-unconfirmed` 的179条没有收费定义，单位为null，保留参考价格但不能使用，不推测单位。来源包含历史采购参考及地区限制，不代表当前实际医院价格。

护士以 `check-surgery-preop`（operation v5）传 `admissionId/requestId/expectedRequestVersion/note` 记录术前检查核对；取消（`cancel-surgery`，operation v5）同样传 `requestId/expectedRequestVersion/note`。医生以 `confirm-surgery-consent`（operation v5）传 `admissionId/requestId/expectedRequestVersion/expectedDiagnosisRevision`（来自 `clinical` 读取的 `diagnosis.revision`，未确认主诊断时为 `0`）、签署身份 `signerRole`（`patient | family-proxy`）、`signerName`（`family-proxy` 必填 `signerRelationship`）、`patientChoice: "agree"`、可选 `individualizedRisks` 与可选 `note`：服务端在同一事务校验 `diagnosis.revision === expectedDiagnosisRevision`（不一致以 `INPATIENT_SURGERY_CONFLICT` 拒绝，防止签署期间主诊断变更导致审阅正文与落盘快照不一致），并重读权威患者、住院号、当前已确认住院主诊断、手术通知单要素与谈话医师，按具体术式模板（冠脉造影、冠脉造影及必要时同台 PCI 联合、药物洗脱支架置入、冠脉球囊成形或通用外科备选模板）生成并持久化不可变一术一议知情同意书快照 `consentConfirmation.document`，不接入真实手写生物特征硬件签名。两项准备均完成才能执行，手术开始后不可覆盖重签。准备和执行按当前住院科室及病区责任授权，原申请作者身份不会阻止合法接管。

`surgery-consent.json` 合成示例；恢复原意图时保持原文件与原幂等键不变：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-surgery-request",
  "expectedRequestVersion": 1,
  "expectedDiagnosisRevision": 1,
  "signerRole": "patient",
  "signerName": "合成患者",
  "patientChoice": "agree",
  "individualizedRisks": "合并慢性肾脏病，已充分沟通围术期水化与对比剂肾损伤防范方案"
}
```

执行（`execute-surgery`，operation v7）传 `admissionId/requestId/expectedRequestVersion`、实际 `procedureId/catalogVersion`、可选 `note`、`materials` 及可选台内基数药 `medications`（每项为 `medicationId/catalogVersion/doseText/quantity/routeCode`，同批品种不重复）；耗材每项为 `materialId/catalogVersion/quantity`（引用预留带 `reservationId`），未使用时显式空数组。常规使用台内基数药不触发必填备注：只要实际术式与计划一致、全部耗材绑定本台有效预留（`reservation.requestId === requestId`）、无遗留未消耗本台预留且与已确认术前清单一致，即可省略 `note`；实际术式变更、含无预留或通用住院预留耗材、遗留未消耗本台预留或偏离已确认术前清单时必须填写 `note`，否则拒绝并返回 `INPATIENT_SURGERY_NOTE_REQUIRED`（HTTP 400）。server 按实际目录冻结手术、耗材、台内基数药及该术式配置的术中联动专科护理（`linkedNursing`）价格，原子保存唯一 `Procedure`、耗材、关联 `partOf: Procedure/<executionId>` 的 `MedicationAdministration`（不生成病房 `MedicationRequest`、不经过护士校对／药房发药、不扣减中心药房库存）与逐项 `ChargeItem`（含冻结甲／乙／丙医保快照）；当手术申请的 `preopOrderPolicy` 为 `stop-on-completion` 且本台推进至终态 `completed`（进入中间态 `standby-pci` 时不提前停嘱）时，同一完成事务原子将本住院全部 `duration="long"` 且处于 `signed`/`verified` 的术前药品与护理医嘱置为 `stop-requested`（保留全部临时医嘱，写入 `clinmesh-stop-reason` 备注并交由病区护士按既有 `verify-stop-order` 核停取消待执行任务，同时立即释放同药／药理互斥阻断以便医生即时重开术后医嘱；`continue-active` 策略保留全部术前在执医嘱）。不得传任意收费金额，不推断未记录耗材或手术；原始实施不能取消删除；独立财务冲正仍走收费员原费用关联入口，临床耗材记录更正沿下述窄 Command 办理。未实施未取消申请阻断出院。

术中逐笔入口复用同一住院、申请和实际 Procedure。`start-surgery`（operation v5）传 `admissionId/requestId/expectedRequestVersion/procedureId/catalogVersion` 与可选 `note`：实际术式与计划一致时可省略 `note`，实际术式变更时必须填写 `note`（缺省返回 `INPATIENT_SURGERY_NOTE_REQUIRED`）。两项准备齐全后创建 `inProgress`，不登记耗材、不收术式费或联动护理费，也不完成手术。`surgeries.executions` 只包含已完成操作；`inProgress` 不可用于术后医嘱或首页主操作。已经开始的申请不能再取消、重做准备或走一次性 `execute-surgery`；旧一次性接口仍要求预留整笔原样替换。

`record-surgery-medication`（operation v3）在手术 `in-progress` 期间传当前申请版本、`executionId`、可选 `note` 和单个台内基数药 `medication`（`medicationId/catalogVersion/doseText/quantity/routeCode`）：服务端严格校验 `surgicalBaseStock` 目录版本、有效确认药物过敏红线（`MEDICATION_ALLERGY_CONFLICT`，附结构化 `clinicalQuality.redLines`）、受控给药途径（`MEDICATION_ROUTE_NOT_ALLOWED`）及整数制剂单位换算与单次极量（`MEDICATION_DOSAGE_NOT_ALLOWED`），同时豁免病房在用长期／PRN 医嘱的重复开立互斥（`MEDICATION_COMBINATION_NOT_ALLOWED`），原子写入 `MedicationAdministration` 与药品 `ChargeItem`；结果未知时保留原输入和幂等键查询 `inpatient.surgery.record-medication` 原 receipt。

`surgery-medication.json` 合成示例；首次提交前以本次读取的住院、手术申请版本、进行中 `executionId` 及台内目录版本替换，恢复时保持原文件不变：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-surgery-request",
  "expectedRequestVersion": 4,
  "executionId": "synthetic-execution",
  "medication": {
    "medicationId": "medication-surgical-lidocaine",
    "catalogVersion": 1,
    "doseText": "5 mL",
    "quantity": 5,
    "routeCode": "IH"
  }
}
```

`record-surgery-material`（operation v5）传当前申请版本、`executionId`、可选 `note` 和单个 `material`：`materialId/catalogVersion/quantity`，引用预留时另带 `reservationId/expectedReservationVersion`。显式绑定本台手术有效预留（`reservation.requestId === requestId`）且不超过余量时可省略 `note`；无预留额外使用或仅关联全住院通用预留（`reservation.requestId === null`）时必须填写 `note`，否则返回 `INPATIENT_SURGERY_NOTE_REQUIRED`。每笔立即按共享收费 owner 记费，不完成术式；同产品可分多笔。预留的原数量保留，`consumedQuantity/remainingQuantity/version` 分别表达已消耗、尚未使用和当前版本；只把剩余预留计入费用推演。全耗尽才为 `replaced`，额外使用显式不引用预留。预留版本、归属、产品、单位或余量冲突均拒绝，不跨版本取价。

`correct-surgery-material`（operation v4）传当前申请版本、`executionId/materialUseId` 与必填 `note`，可附 `replacement`（形状同 `material`）。不带 replacement 表示撤销错误记录；带 replacement 追加正确使用。原记录保存在 `materialHistory`，仅 `materials` 表达当前有效使用。`correction` 引用原费用、精确冲正和替代使用 ID；已有收费员冲正时只引用、不再次冲正。更正允许术中及术后账户尚开放、病案未归档时办理，不代表实际取出器械或退库存，不修改既有原始数量或收费金额。单独财务冲正不自动更正临床使用事实，记录／费用疑点仍需核实。

手术完成后发现漏记时，使用 `supplement-surgery-material`（`inpatient.surgery.supplement-material`，operation v4），不要求已有 `materialUseId`，`note` 保持必填。仅允许仍在院、账户开放且未归档的原住院，必须引用原已完成手术和当前申请版本。`material` 与逐笔登记相同，另附 `expectedCharge` 核对已审阅的收费定义 `id/priceFen/unit`；这些是断言，不是指定价格。有效预留按其冻结单价消费，冻结收费身份和单位须与当前目录一致；依据缺失或不一致返回 `INPATIENT_RESERVATION_CONFLICT`，重新核对后可选当前目录额外使用。已释放预留保持关闭，另记不引用预留的额外使用。以下为合成目录下的独立球囊补登记示例，执行前用当前读取结果替换身份、版本和计费依据：

```json
{"admissionId":"synthetic-admission","requestId":"synthetic-request","expectedRequestVersion":4,"executionId":"synthetic-execution","note":"术后核实漏记一只球囊","material":{"materialId":"hospital-material-balloon","catalogVersion":1,"quantity":1},"expectedCharge":{"id":"hospital-charge-material-balloon","priceFen":40000,"unit":"个"}}
```

成功只追加本笔使用和材料费，原手术完成事实与术式费保留；历史以 `recordingKind=postoperative-addendum` 标记登记人、时间和依据。`CATALOG_CONFLICT`、`INPATIENT_SURGERY_CONFLICT` 或预留冲突须刷新后重新核对；`INPATIENT_SURGERY_NOT_COMPLETED` 不可通过重新完成手术绕过。结果未知先查询 `inpatient.surgery.supplement-material` 原幂等键的 receipt，再恢复原意图，不换键重复补记。

完成前用 `preview-surgery-completion`（operation v5）核实真实最终总量：传当前 `admissionId/requestId/expectedRequestVersion/executionId`、可选 `note`、`finalMaterials` 和 `releaseReservations`。全部最终项与已登记量一致（`deltaQuantity === 0`）、无本台未用预留且无未解释术前清单少用时（含纯无耗材手术及术中已说明原因的额外使用）可省略 `note`；存在数量增减差额、未用预留保留或释放、或术前清单少用／无法核验时必须填写 `note`，否则返回 `INPATIENT_SURGERY_NOTE_REQUIRED`。每个最终项为 `materialId/catalogVersion/quantity/materialUseIds`；quantity 可为0，来源列表必须恰好覆盖当前全部有效使用，已更正历史不能重用。不同冻结依据及预留身份分别列项；新增项的来源列表为空。消耗原预留须显式带 `reservationId/expectedReservationVersion`，多个候选不能按名称自动选取。增加超过原预留余量时，另列不引用预留的额外使用。释放项只能引用本手术的原预留身份和当前版本；空数组保留全部余量。

预览使用 POST 传递核实清单，仍是 `risk=read` 的只读查询，不产生 Command receipt。连接中断、响应无效或 5xx 按读取错误处理；需要继续时可重新执行同份预览，核对有效结果后再决定完成，不能以失败预览提交完成。预览返回每项净实际量差额、冻结计价依据、`materialDeltaFen/procedureAmountFen/nursingAmountFen/linkedNursing/totalDeltaFen`（术中逐笔已记账的台内基数药不重复计入差额）、本次手术的 `preopOrderPolicy` 与将在完成时自动申请停用的在执术前长期医嘱列表 `autoStopPreopOrders`（`continue-active` 或进入 `standby-pci` 中间态时为空数组）、未选保留项及按归一化 `note`（缺省或空白与结构化默认留痕一致）计算的 `fingerprint`。`complete-surgery`（operation v7）在原完成字段外带 `reconciliation`，其内容为同份 `finalMaterials/releaseReservations` 及 `expectedFingerprint`，并保持与预览一致的 `note`（同省略或同填写）。同一 Command 内只追加本次增加，减少或归零沿原使用追加更正／原费用冲正，已有财务冲正只引用；零量不新增零使用或零收费，完成同一 Procedure 原子收一次术式费及该术式绑定的术中专科护理费（未配置绑定术式不收费），并在终结为 `completed` 且 `preopOrderPolicy="stop-on-completion"` 时于同一事务将 `autoStopPreopOrders` 原子推进至 `stop-requested`。仅释放明确选择的原预留，未选项在 warnings 中说明保留。目录、冻结价、用量、费用、预留或待停术前长期医嘱变化导致 `INPATIENT_SURGERY_REVIEW_CONFLICT`，须重新读取和预览，历史不回写。

不带 `reconciliation` 的旧完成输入在无本台未用预留且无术前清单少用／冲突时也可省略 `note`，只收一次术式费并保留全部未选预留；存在本台未用预留或术前清单少用仍须填写 `note`（否则返回 `INPATIENT_SURGERY_NOTE_REQUIRED`），旧幂等键和历史回执继续恢复。明确关闭的预留保留 `releaseReason`；术后更正仅对已经明确关闭的预留保持关闭，未选预留的退回量继续保留。每个写入均需原幂等键；结果未知先查 `inpatient.surgery.complete` 原 receipt，不能改写未知意图或换键重做。

`surgery-final-review.json` 合成示例；原使用身份和版本来自本次读取，空清单也可确认实际未用：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-surgery-request",
  "expectedRequestVersion": 4,
  "executionId": "synthetic-execution",
  "note": "合成最终真实用量核实",
  "finalMaterials": [{ "materialId": "hospital-material-stent", "catalogVersion": 1, "quantity": 1, "materialUseIds": [] }],
  "releaseReservations": []
}
```

审阅预览后，把该文件的两份清单原样置于完成输入的 `reconciliation`，并将返回的 `fingerprint` 放入 `expectedFingerprint`；不得自行填写金额或构造指纹。

术后医嘱重整复用 `order-set-drafts`（传 `--surgery-execution-id` 按已完成术式匹配术后成套模板并自动跳过术前已在用／互斥在用药物与在途检查）、`issue-order`（operation v10，附可选 `surgeryExecutionId` 开立术后药品与病房术后护理服务）及 `issue-investigation`（operation v5，附可选 `surgeryExecutionId` 开立术后复查检验与功能检查）；`surgeryExecutionId` 只能引用 `surgeries.executions` 中本次住院实际完成的 ID，申请 ID、进行中手术、已取消计划、既往史及其他住院实施 ID 均拒绝。医嘱与检验继续沿用原护士校对／送检、药师发药和护士给药流程，不因术后关联而自动执行。结果未知时保持原输入、原版本和同一key，先查原 Command receipt，不能刷新版本换key重复实施或计费。

`surgery-execution.json` 合成示例；首次提交前以本次读取的申请、版本、实际术式及实际用量替换，恢复时保持原文件不变：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-surgery-request",
  "expectedRequestVersion": 3,
  "procedureId": "hospital-surgery-5",
  "catalogVersion": 1,
  "note": "合成示教实际实施记录",
  "materials": [{
    "materialId": "hospital-material-suture",
    "catalogVersion": 1,
    "quantity": 2
  }],
  "medications": [{
    "medicationId": "medication-surgical-lidocaine",
    "catalogVersion": 1,
    "doseText": "5 mL",
    "quantity": 5,
    "routeCode": "IH"
  }]
}
```

### 同台冠脉造影转 PCI（Ad-hoc PCI）

当 `standbyAdHocPci=true` 且已签署 `coronary-angiography-ad-hoc-pci` 联合知情同意书的冠脉造影完成并进入 `standby-pci` 且已产出有效造影报告（`final` 或含临床所见的 `partial`）后，医生无需二次提交手术申请或二次护士术前核对：

1. 若明确需要血运重建，使用 `convert-surgery-to-pci`（`inpatient.surgery.convert-to-pci` v2）选定 PCI 术式（`00.6600`／`00.6600x008`／`36.0700`）。该命令在同一事务内执行 `#523` `FFR > 0.80` 临床质控（`PCI_NON_ISCHEMIC_LESION` 返回 409 `CLINICAL_QUALITY_ALERT` 或附合规 `clinicalOverride`），成功后自动创建 PCI 选型草稿、触发 `surgeryStage="ad-hoc-pci"` 阶段耗材预计与指南意见。后续按既有 `material-estimates` → `confirm-material-estimate` → `start-surgery` / `record-surgery-material` / `record-surgery-medication` / `preview-surgery-completion` / `complete-surgery`（或 `execute-surgery`）在**同一 `requestId`** 下完成第二阶段 PCI，生成 `executionStage="ad-hoc-pci"` 且 `partOf: Procedure/<造影executionId>` 的独立 `Procedure`。同台冠脉造影与 PCI 仅在造影完成时收取一次 `术中介入专科护理`（`80.00 元`），同台 PCI 阶段不再重复计收并显式标记 `sameSessionNursingIncluded=true`。完成后不会自动改写首页主操作，医生可在住院期间显式调用 `submit-record` 将 `36.0700` 确认为主操作以刷新 DRG 预分组至 `FM39`。
2. 若造影评估无需行 PCI 或决定放弃已转换但尚未开始的同台 PCI，使用 `finalize-surgery-standby`（`inpatient.surgery.finalize-standby` v2）将申请收口为 `completed`（仅造影结束时 `note` 选填；放弃已转换同台 PCI 时 `note` 必填，并原子释放该申请 `surgeryStage="ad-hoc-pci"` 全部预留、取消同台 PCI 耗材预计与指南意见，完整保留已完成的冠脉造影事实；若原申请 `preopOrderPolicy="stop-on-completion"`，收口事务同步将术前有效长期医嘱推进至 `stop-requested`）。结果未知先按原输入与原幂等键查对应 operation 的 receipt。

`surgery-convert-to-pci.json` 合成示例：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-surgery-request",
  "expectedRequestVersion": 4,
  "procedureId": "hospital-surgery-3",
  "catalogVersion": 1,
  "note": "造影示前降支近段 85% 狭窄且 FFR 0.72，同台直接转行药物洗脱支架置入"
}
```

`surgery-finalize-standby.json` 合成示例：

```json
{
  "admissionId": "synthetic-admission",
  "requestId": "synthetic-surgery-request",
  "expectedRequestVersion": 4,
  "note": "冠脉造影示轻度狭窄，FFR 0.88，暂行药物保守治疗并结束本台手术"
}
```

## 检查检验与转科

```bash
clinmesh inpatient investigation-catalog
clinmesh inpatient investigations --admission-id <admission-id>
clinmesh inpatient issue-investigation --input @investigation.json --idempotency-key <key>
clinmesh inpatient send-investigation --input @investigation-action.json --idempotency-key <key>
clinmesh inpatient cancel-investigation --input @investigation-action.json --idempotency-key <key>
clinmesh inpatient retry-investigation --input @investigation-action.json --idempotency-key <key>
clinmesh inpatient acknowledge-investigation --input @report-acknowledgement.json --idempotency-key <key>
```

住院医生只从 `investigation-catalog` 选择 `available=true` 且有明确 `priceFen` 的项目。`unavailableReason=unpriced` 表示尚未声明住院价格，不表示免费；`laboratory-cn` 全量 15 个常用检验组合（含 `CN-LAB-CBC-5DIFF`、肝功能、肾功能、肝肾功能、电解质、凝血功能、`CN-LAB-CARDIAC`、血脂、空腹血糖、糖化血红蛋白、尿常规、炎症指标、甲状腺功能、乙肝五项、基础肿瘤标志物组合）及全部原子检验项目（含 `2100404B` 高敏肌钙蛋白I、`2100704A` NT-proBNP、`0300101A` 红细胞沉降率等）在新 Epoch 默认具备正整数门诊与住院合成价，其他已声明的正数住院价按原目录执行，不宣称国家收费标准。`investigation-catalog` 对 `laboratory` 项目额外返回 `isPanel`、`memberCount`、`laboratoryCategory`（`hematology-coagulation`、`biochemistry`、`cardiac-metabolic`、`urinalysis-infection`、`endocrine-tumor` 及 PCI 术前 9 项专属 `preop-routine`）、`specimen` 与结构化 `specimenContainer`（管帽颜色、容器名称、标本类别、采集混匀要求与 `mergeable` 标记），供医生工作台按组合／专科分类筛选或一键整类加入待开清单（单模态常规检验不进入跨模态专病组套 `Order Set Template`）。`issue-investigation`（operation v5，其余 `inpatient.investigation.*` 同步升级为 v5）接受可选 `surgeryExecutionId`（校验属于本次住院已完成 `Procedure` 后落库术后医技关联、写入 FHIR `ServiceRequest.supportingInfo` 并在 `investigations` 读取结果中返回）；开立固定目录版本、收费定义、执行完成触发点和本次住院的合成病例来源；无来源患者不支持生成报告，不使用其他病例或 Scenario 的正常结果代替。

`investigation.json` 合成示例；用当前受信读取的住院版本和可开展目录版本替换示例值：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "catalogVersion": 1,
  "selection": {
    "kind": "imaging",
    "serviceId": "imaging-chest-radiograph",
    "indication": "咳嗽两周，评估肺部情况"
  }
}
```

无像素 ECG/TTE 使用 `selection.kind=examination`、当前目录的 `serviceId` 和 `indication`，与放射使用不同申请类型。护士送检后发布文字和结构化结果，不要求素材或影像阅读器；必须通过同一 `acknowledge-investigation` 命令确认当前报告版本，出院门禁照常汇总。作者定义病例缺少完整精确真值、普通 Synthea 成人病例存在心血管阳性冲突时保留明确失败，不生成正常报告。

`inpatient-examination.json` 使用相同开立命令，替换为当前住院和目录版本：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "catalogVersion": 1,
  "selection": {
    "kind": "examination",
    "serviceId": "examination-tte",
    "indication": "评估心脏结构及左室收缩功能"
  }
}
```

```bash
clinmesh inpatient issue-investigation --input @inpatient-examination.json --idempotency-key <key>
```

检验选择为 `kind=laboratory`、`catalogItemId` 和目录允许的 `indicationCode`。医生开立后保持待送检，病区护士校对并送检才进入原 LIS/RIS 申请内核：护士工作台对当前待送检的 `laboratory` 申请按 `specimenContainer`（`mergeable=true` 的同规格采血管自动合并，如紫头 EDTA-K2 全血、黄头促凝血清、蓝头 1:9 枸橼酸抗凝血浆、黑头 1:4 血沉管与清洁尿管；混合标本与特殊标本 `mergeable=false` 独立核对）聚类为采血管卡片，与非采血 `examination`／`imaging` 申请并列展示，已送检或已取消申请保持独立状态而不混入待采血管；确认送检后底层仍按每个 `requestId` 与独立幂等键逐项调用 `inpatient.investigation.send`，不新增整管批量写命令。操作文件传 `admissionId/requestId/expectedRequestVersion/serviceRequestVersion/taskVersion`；已阅另传当前 `diagnosticReportId/diagnosticReportVersion`，影像须当前可读取。检验目录定量定义含可选 `criticalMinimum`/`criticalMaximum` 危急值上下限，定量检验结果（及更正后重算结果）含独立于 `interpretation` 的可选布尔 `critical` 危急值标记。仅未送检或明确生成失败的申请可取消；已送检在途申请继续完成。来源不相容或不支持的检验不可重试，须取消。报告更正保留原报告和已阅事实，不再次收执行费。

```bash
clinmesh inpatient transfer-catalog
clinmesh inpatient transfers --admission-id <admission-id>
clinmesh inpatient incoming-transfers
clinmesh inpatient request-transfer --input @transfer.json --idempotency-key <key>
clinmesh inpatient handover-transfer --input @transfer-action.json --idempotency-key <key>
clinmesh inpatient receive-transfer --input @transfer-receive.json --idempotency-key <key>
clinmesh inpatient cancel-transfer --input @transfer-action.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.investigation.issue --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.transfer.receive --idempotency-key <key>
```

转科依次由医生申请、原病区护士交接、目标病区护士接收。目标护士从 `incoming-transfers` 读取接收所需身份、原因和任务版本；普通住院详情仍按当前科室限制，不借转科任务读取未接收患者的诊断或账目。交接及接收前原科医嘱须停嘱并核停，未执行任务明确取消，未送检申请须送检或取消，未实施手术须完成或取消。已发未给的取消保留实际发药、库存和费用；已送检的检查在途报告继续归本次住院，由新科责任医生处理。

转科申请传 `admissionId/encounterVersion/targetWardId/reason`；交接和取消传 `admissionId/encounterVersion/transferId/expectedTransferVersion`，接收另传目标病区空床 `bedId`。接收事务再次核验全部前置条件，并一起切换床位占用、科室、病区和 Encounter；旧科随后无权读写，新执行与床费归新科，既往费用不改。重复与结果不明继续保留完整原输入和同一幂等键，先查原 receipt，不换版本盲重发。

## 出院、结算、清床与召回

```bash
clinmesh inpatient discharge-events --admission-id <admission-id>
clinmesh inpatient issue-discharge --input @discharge.json --idempotency-key <key>
clinmesh inpatient depart --input @departure.json --idempotency-key <key>
clinmesh inpatient settlement-preview --admission-id <admission-id>
clinmesh inpatient payments --admission-id <admission-id>
clinmesh inpatient preview-payment --input @inpatient-payment.json --idempotency-key <key>
clinmesh inpatient confirm-payment --input @inpatient-confirmation.json --idempotency-key <key> --yes
clinmesh inpatient recover-payment --input @inpatient-payment-recovery.json --idempotency-key <key> --yes
clinmesh inpatient preview-refund --input @inpatient-refund.json --idempotency-key <key>
clinmesh inpatient confirm-refund --input @inpatient-confirmation.json --idempotency-key <key> --yes
clinmesh inpatient recover-refund --input @inpatient-refund-recovery.json --idempotency-key <key> --yes
clinmesh inpatient settle --input @settlement.json --idempotency-key <key> --yes
clinmesh inpatient clear-bed --input @discharge.json --idempotency-key <key>
clinmesh inpatient recall --input @discharge.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.discharge.settle --idempotency-key <key>
```

医生开出院医嘱只进入 `discharge-pending`，不出区、不结算、不释放床位。`discharge.json` 传 `admissionId/encounterVersion/reason`；护士出区使用相同字段，并显式选择 `departureMethod`：`home`医嘱离院、`transfer`医嘱转院、`against-advice`非医嘱离院、`death`死亡、`other`其他。这是本院仿真字段，不宣称国家上报编码。出院医嘱、出区及结算都重查未收口手术、检查检验和转科；检查已reported但未阅可放行，不套用门诊全已阅门禁。出区前医嘱须全部 stopped/completed，任务全部 completed/cancelled；待出院仍允许医生申请停嘱和护士核停，禁止新增、校对和执行医嘱。已发未给任务可核停取消，保留发药、库存和费用，不强迫补给药或自动退库存。尚未出区期间继续产生声明的床日费，实际出区后停止。

收费员只能读取窄财务和资金记录，不能读取出院临床说明或离院方式。`payments` 读取当前首次结算的原款、成功收退款、剩余差额及未知尝试。登记原预交金继续有效；追加预交金用 `kind=deposit`，已出区补缴用 `kind=supplement`，输入正整数分 `amountFen` 与合计相等的 `tenders`（cash、bank-card、mobile各最多一项）。合成渠道显式选 `simulatorRule`：success、decline、ambiguous、ambiguous-decline或ambiguous-pending。先预览，再将响应的 `admissionId/previewId/commitToken` 写入确认文件；确认只消费原预览，不能追加金额或方式。

单笔退款上限为 `1_000_000_000` 分（1000万元），超限请求在预览时拒绝，大额须分多次退。每次重新读取剩余应退差额及原款余额，再预览、审阅并确认；未知结果先恢复原尝试。默认现金结清的差额超过该单笔上限时返回 `INPATIENT_FUNDS_REQUIRED`，先分次办理收退款再重新预览结算。

`inpatient-refund.json` 为单笔上限示例，首次提交前替换实际住院及原款ID：

```json
{"admissionId":"synthetic-admission","sourceId":"synthetic-payment","amountFen":1000000000,"simulatorRule":"success"}
```

`inpatient-payment.json` 合成示例，首次提交前替换本次住院ID：

```json
{
  "admissionId": "synthetic-admission",
  "kind": "deposit",
  "amountFen": 10000,
  "tenders": [{ "method": "cash", "amountFen": 4000 }, { "method": "mobile", "amountFen": 6000 }],
  "simulatorRule": "success"
}
```

退款预览传本次 `admissionId`、`payments.sources` 返回的原款 `sourceId`、正数 `amountFen` 与 `simulatorRule`；须在已出区、未封账窗口且不超过应退差额和原款可退余额。成功补缴也可作为原款，退款按冻结方式分配，保留原入金。收款恢复文件传 `admissionId/paymentId/expectedPaymentVersion`，退款恢复传 `admissionId/refundId/expectedRefundVersion`；恢复查询原尝试，不能换key重收退。`ambiguous` 不计成功资金，并占用退款原款；未知时 `INPATIENT_FUNDS_PENDING` 阻止新收退款和封账，但医生出院医嘱、护士出区仍按原临床条件办理。拒绝释放占用，持续未知保留原尝试继续查询。

首次结算前读取 `settlement-preview`，保留完整 `encounterVersion/fingerprint/chargesFen/balanceFen`；该预览仍展示费用与原预交金的原始补退口径，实际尚应收退以 `payments.remainingFen` 为准。已有独立收退款尝试时，须先使剩余差额为零，再明确重新预览并封账；`INPATIENT_FUNDS_REQUIRED` 要求继续按差额收退。尚无独立尝试的旧结算调用保留人工审阅后默认现金结清兼容；已有拒绝或未知时不能走默认路径绕过。使用 `settlement.json` 提交：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "4",
  "fingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "expectedChargesFen": 5000,
  "expectedBalanceFen": -95000
}
```

示例指纹不可用于真实提交；首次提交前用实际预览替换，重试保持原文件不变。server 在 Command 事务重读逐项费用、冲正、资金与状态，校验原指纹及金额；Encounter版本不变或费用净额相同也不证明明细未变。`INPATIENT_SETTLEMENT_PREVIEW_STALE` 或 `INPATIENT_PAYMENT_PREVIEW_STALE` 要求重新审阅新明细并显式取得新预览后开始新意图。传输结果未知先查对应operation原receipt，继续原完整输入与原幂等键；渠道 `ambiguous` 则查询原资金尝试，两种恢复不能相互替代。已结算封账，普通新增或冲正费用拒绝；只有护士清床才释放床位。

召回只允许当前负责住院医生在已出区、未结算、未清床且原床仍由本次住院保留时办理；与结算竞争仅一个成功。召回追加关联原出区的逆向事件与床位 period，保留原出区时间、离院方式和审计，不恢复旧医嘱。结算后再次收治通过新的 register 创建独立住院。

## 病案首页、编码审核与归档

结算后的费用补计、冲减及原款收退款使用[后续财务更正](#结算清床及归档后的财务更正)，不通过普通临床写入或解档处理。

1. 用 `record` 读取四组核心字段、当前 `sourcesHash` 与首页 `revision`。诊断来自正式诊断确认，操作只来自本次实际执行；有实际操作时主管医生显式选 `mainProcedureExecutionId`，无操作时明确 `null`。需要补充出区后诊断时仍用 `confirm-diagnosis`，可在清床后未归档窗口纠正，其他医嘱、库存和资金动作不因此恢复。
2. 主管医生在院可先显式保存主操作供预分组使用，离院结算后重新核对并提交正式首页修订；患者离院后病案人员核编码来源，针对同一修订与来源审核通过或附原因退回（未离院病例审核通过或退回均返回 `INPATIENT_RECORD_INCOMPLETE`）。临床版2022诊断保留完整编码、固定Release和来源定位；院内备用编码可提交待审稿，但须通过正式诊断入口更正后才可批准。临床版来源不证明医保等价或原始工作簿权威身份独立核验，操作3.0为有界摘录。
3. 归档要求已结算、已清床、核心字段完整、唯一主诊断、本次有效实际主操作、当前审核通过、无在途事项且账目资金一致。归档读取固定快照；归档后普通写入及报告更正拒绝，既有原receipt无写重放仍可用。当前Epoch内Scenario完成后人类会话仍可读归档；已失效Agent Grant不因此恢复。

```bash
clinmesh inpatient record --admission-id <admission-id>
clinmesh inpatient submit-record --input @record-submit.json --idempotency-key <key>
clinmesh inpatient review-record --input @record-review.json --idempotency-key <key>
clinmesh inpatient archive-record --input @record-archive.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.record.archive --idempotency-key <key>
```

`record-submit.json`（示例hash必须换成实际审阅后的来源指纹）：

```json
{
  "admissionId": "synthetic-admission",
  "expectedRevision": 0,
  "expectedSourcesHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "mainProcedureExecutionId": null
}
```

`record-review.json`：

```json
{
  "admissionId": "synthetic-admission",
  "expectedRevision": 1,
  "expectedSourcesHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "outcome": "approved"
}
```

`record-archive.json`：

```json
{
  "admissionId": "synthetic-admission",
  "expectedRevision": 1,
  "expectedSourcesHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

`INPATIENT_RECORD_STALE` 表示来源或修订变化，旧审核已失效；重新审阅事实，由医生提交新首页再审核。`INPATIENT_RECORD_INCOMPLETE` 表示患者尚未离院或首页核心字段、唯一主诊断不完整，不能通过或提前退回在院主操作快照。`INPATIENT_RECORD_CODING_UNSUPPORTED` 要求诊断来自有效参考发行版，或经已批准的精确（`exact`）术语映射落到 `diagnosis` 域标准概念（未映射、非精确、待审或已驳回编码不能通过审核）。`INPATIENT_RECORD_ARCHIVED` 表示当前病案只读。结果未知先查同operation原receipt，保留原输入、修订/hash和幂等键；不能自动刷新hash或换key重做。

## 结算、清床及归档后的财务更正

首次结算后，收费员先读取 `financial-adjustments`，分别核对首次冻结费用、净资金和当前更正差异。病案人员可只读此差异；医生、护士、医保或管理员岗位不取得收退款权限。当前 Workspace/Epoch 的人类收费会话可在 active/completed Run 办理窄财务更正，closed Run 与失效 Agent Grant 不开放新写。

```bash
clinmesh inpatient financial-adjustments --admission-id <admission-id>
clinmesh inpatient adjust-finance --input @financial-adjustment.json --idempotency-key <key> --yes
clinmesh inpatient preview-financial-refund --input @financial-refund.json --idempotency-key <key>
clinmesh inpatient confirm-financial-refund --input @financial-confirm.json --idempotency-key <key> --yes
clinmesh inpatient recover-financial-refund --input @financial-refund-recovery.json --idempotency-key <key> --yes
clinmesh inpatient preview-financial-payment --input @financial-payment.json --idempotency-key <key>
clinmesh inpatient confirm-financial-payment --input @financial-confirm.json --idempotency-key <key> --yes
clinmesh inpatient recover-financial-payment --input @financial-payment-recovery.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id inpatient.financial.refund.confirm --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.financial.payment.confirm --idempotency-key <key>
```

`financial-adjustment.json` 引用本次住院有效的正数原费用，`direction` 为 `decrease` 冲减或 `increase` 补计，金额为正整数分。冲减不超过当前剩余费用。用当前读取指纹替换示例后，人工确认方向、金额和具体原因；更正只追加费用差异，不发送资金：

```json
{"admissionId":"synthetic-admission","chargeId":"synthetic-charge","direction":"decrease","amountFen":2000,"expectedFingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","reason":"合成床日费核对冲减"}
```

未投保住院的 `financial-refund.json` 使用当前冲减的 `adjustmentId`、成功原交易与其余额版本。退款同时受该依据剩余额度、全账待退净额和原款可退余额约束；成功/未知退款共享同一原交易及原方式余额，不能换原交易绕过依据额度。投保住院先完成下述医保更正，再按患者现金差额办理：

```json
{"admissionId":"synthetic-admission","adjustmentId":"synthetic-adjustment","sourceKind":"inpatient-deposit","sourceId":"synthetic-payment","amountFen":2000,"expectedSourceVersion":1,"expectedFingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","simulatorRule":"ambiguous"}
```

未投保住院的 `financial-payment.json` 只关联 `increase` 补计依据，以当前待收净差额为上限，组合 `tenders` 合计须等于金额；示例中的依据与指纹需替换为实际读取结果：

```json
{"admissionId":"synthetic-admission","adjustmentId":"synthetic-adjustment","amountFen":1500,"tenders":[{"method":"cash","amountFen":1000},{"method":"bank-card","amountFen":500}],"expectedFingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","simulatorRule":"ambiguous"}
```

`financial-confirm.json` 只使用对应预览返回的 `previewId/commitToken`，五分钟内由原岗位上下文人工审阅后确认。预览过期或 `INPATIENT_FINANCIAL_PREVIEW_STALE` 时重新读取并审阅，不自动换指纹确认：

```json
{"admissionId":"synthetic-admission","previewId":"synthetic-preview","commitToken":"replace-with-original-preview-token"}
```

响应丢失先查原 Command receipt，并保留完整原输入和幂等键。渠道结果未知时，新的补收及退款预览或确认返回 `INPATIENT_FUNDS_PENDING`，即使仍有剩余差额或改选其他原交易也须先查询原尝试。`financial-refund-recovery.json` 与 `financial-payment-recovery.json` 分别使用实际原 ID 和版本，不接受金额或 outcome；取得确定结果后重新读取差额并审阅新预览：

```json
{"admissionId":"synthetic-admission","refundId":"synthetic-refund","expectedRefundVersion":1}
```

```json
{"admissionId":"synthetic-admission","paymentId":"synthetic-payment","expectedPaymentVersion":1}
```

成功、拒绝、未知分别保留原尝试和追加查询结果；未知金额预占，不得重收重退。确定拒绝后可按最新依据和差额重新预览。未投保住院的相反方向费用更正先抵消未处理差额，未知资金仍待查明。后续调整不改写原费用、首次结算及归档快照，不恢复床位、不撤销出区或解档；后续未知只使该调整待处理，首次财务完成与清床归档不倒退。

### 后续患者医保更正

首次结算含医保时，每次只办理一个未完成财务更正。住院医嘱、检查与计费在开立与入账时冻结品规级甲/乙/丙合成医保快照，后续目录调整不影响既有费用和已结算分摊。追加费用调整后，读取 `financial-adjustments.insurance`，核对 `original` 首次待遇、当前 `active`、原年度 `balance` 和 `cycles` 的原待遇／补偿／新待遇引用。先补偿当前有效待遇，再按更正后权威费用、首次冻结覆盖属性、原年度及原方案预览并确认；不能通过普通 `insurance cancel/confirm` 绕开首次封账。

```bash
clinmesh inpatient financial-insurance cancel --input @insurance-compensation.json --idempotency-key <key>
clinmesh inpatient financial-insurance preview --input @insurance-correction-preview.json --idempotency-key <key>
clinmesh inpatient financial-insurance confirm --input @insurance-correction-confirm.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.financial.insurance.cancel --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.financial.insurance.confirm --idempotency-key <key>
```

三个输入均带 `admissionId/adjustmentId`。补偿另传当前 `settlementId/expectedBalanceVersion/expectedFingerprint`；预览传当前 `expectedFingerprint`；确认只传原预览的 `previewId/commitToken`。输入不接受患者、年度、方案或自行计算的费用。补偿恢复原待遇的精确影响，后来其他就诊的账户与统筹累计继续保留。跨年仍修正原待遇年度。

原年度余额或更正费用变化导致 `INPATIENT_INSURANCE_PREVIEW_STALE` 时，重新读取并审阅新预览，保留原失败结果，不自动替换金额确认。响应丢失先查原 Command receipt，保持原输入和幂等键。`insurance.ready` 后，按 `remainingCollectFen/remainingRefundFen` 使用现有后续收退款命令；医保患者现金差额不受费用更正方向或金额限制，例如冲减费用后，其他就诊占用账户仍可产生补收。未知收退只使当前更正 `unknown`，查原尝试恢复后才可开始下一次更正。

## DRG 预分组、处方推演与医保办核定

1. 临床岗位对未归档住院用 `drg-pregroup` 读取当前正式诊断与实际操作；未提交首页时 `recordRevision=0`，归档病例直读冻结结果，不重算。医保办仅可读归档冻结分组，未归档返回 `INPATIENT_DRG_NOT_ARCHIVED`，不能读取完整首页；复核病例摘要使用 `drg-payer-review-preview`。响应附双轨编码口径与解释路径：病案首页保留临床版 2022 编码，分组器按医保版码域映射，两个口径在结果中分别可追溯。
2. `drg-simulate` 把草稿医嘱对照正式收费、在途承诺、材料预留与草稿推演金额，附依赖指纹及独立的合成医院支付参考。`estimatedFen=null` 表示目录缺价，不以零值填充。推演不产生费用、预留或核定事实。用与待开具单项相同的草稿推演并审阅后，`issue-order` 携带 `expectedDrgFingerprint`；服务端按实际选择重算，`INPATIENT_DRG_EVALUATION_STALE` 要求重新推演与审阅。病例、目录或事实变化均不可继续使用旧指纹，响应丢失先查原回执，沿用原输入和幂等键。
3. 住院医生为计划手术预留材料（归属收费模块 `billing`，路由 `/api/his/v1/inpatient/admissions/:admissionId/material-reservations`，关闭可选 `drg-cn` 模块后仍正常可用）：`encounterVersion` 做预期版本校验，绑定目录 ID、版本与原因；预留不改变临床事实与库存。仅预留态可释放并须附原因。
4. 归档后先用 `drg-payer-review-preview` 读取冻结分组、`caseSummary` 中的病例与编码来源摘要、固定版本合成核定金额，医保办审阅后用 `drg-payer-review` 携带预览的 `encounterVersion` 和 `expectedFingerprint` 核定。`paymentEstimate` 是归档时冻结的医院支付预估；`estimateDifferenceFen` 为核定减原预估，`differenceFen` 为核定减归档收费。旧归档没有预估时前两项为 null，不用当前参数回填。金额由服务端确定性产生，不落真实支付；未归档、缺参数或过期预览明确拒绝，`INPATIENT_DRG_PAYER_PREVIEW_STALE` 后须重新读取与审阅。`drg-payer-reviews` 回查历次核定及依据。

`drg-simulate.postoperativeEstimate` 非空时，表示有实际完成操作尚待当前主操作确认；它是按当前事实重算的术后预计，`formal` 仍是正式结果。展示时注明“待确认主操作”，确认覆盖当前实际操作后该字段清空。`grouping/paymentReference=null` 表示候选不一致或依据不足，保持未知，不按旧正式参考判断接近或已超；费用仍读取当前统一口径。详细合同见[手术费用与医保说明](../../../../docs/architecture/clinical-workflows.md#手术费用与医保说明)。

```bash
clinmesh inpatient drg-pregroup --admission-id <admission-id>
clinmesh inpatient drg-simulate --input @simulation.json
clinmesh inpatient drg-reservations --admission-id <admission-id>
clinmesh inpatient drg-reserve-material --input @reservation.json --idempotency-key <key>
clinmesh inpatient drg-release-reservation --input @release.json --idempotency-key <key>
clinmesh inpatient drg-payer-review-preview --admission-id <admission-id>
clinmesh inpatient drg-payer-review --input @payer-review.json --idempotency-key <key>
clinmesh inpatient drg-payer-reviews --admission-id <admission-id>
clinmesh command receipt get --operation-id inpatient.drg.reservation.create --idempotency-key <key>
```

预留创建、释放与核定均返回标准 Command 回执，业务列表位于 `data`，`effects/auditId/requestId` 用于核对提交结果。响应丢失先按原 operation 和幂等键查 receipt，再核对业务列表；不能因未拿到列表换键重做。

释放明确拒绝时按 `error.reason` 处理：`RESERVATION_REMAINDER_CHANGED` 重新读取并核对余量和预留版本，`RESERVATION_NOT_RELEASABLE` 核对当前状态并停止释放该项；`INPATIENT_RESERVATION_NOT_FOUND` 刷新本次住院的清单，确认原项是否仍在。

`simulation.json`（推演草稿；空草稿等价于只对照已记账事实）：

多个待实施手术计划时，在完整推演中用 `draft.primarySurgeryRequestId` 明确假想主操作；唯一计划可省略。该选择只改变 projected 主次顺序，formal 仍读取首页实际主操作。未选择时 projected 明确输入不完整；`INPATIENT_DRG_PLAN_CONFLICT` 表示计划已取消、完成或不属本次住院，刷新后重新选择。单项医嘱审阅使用与 `issue-order` 实际选择一致的 medications/services 草稿。

```json
{
  "admissionId": "synthetic-admission",
  "draft": {
    "medications": [{ "catalogItemId": "synthetic-medication", "catalogVersion": 1, "doseText": "0.5g", "frequencyCode": "BID", "doseQuantity": 2 }],
    "services": [{ "serviceId": "hospital-service-diabetes-education", "serviceVersion": 1, "quantity": 1 }]
  }
}
```

`reservation.json`：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "materialId": "synthetic-material",
  "catalogVersion": 1,
  "quantity": 1,
  "reason": "合成计划手术材料预留"
}
```

`release.json`：

释放前读取预留的 `version/consumedQuantity/remainingQuantity/status/requestId`，把审阅时的 `version` 写入 `expectedReservationVersion`。审阅后部分使用也会使版本变化；`INPATIENT_RESERVATION_CONFLICT` 时保留失败输入，明确重新审阅后以新键提交新尝试。结果未知时按原 body、原键恢复，不能更新版本后复用原键。该字段对旧单条调用可省略，连续维护始终携带；释放只改变未使用余量，不冲销已记账材料费用。

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "reservationId": "synthetic-reservation",
  "expectedReservationVersion": 1,
  "reason": "合成手术取消释放预留"
}
```

`payer-review.json`：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "expectedFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "reason": "合成医保办模拟核定"
}
```

`CATALOG_CONFLICT` 表示耗材目录、版本或计价单位不可用，换目录条目前先与临床核对。`INPATIENT_RESERVATION_CONFLICT` 表示预留归属、状态、数量或版本冲突，重新读取预留、计划与目录并审阅；预留不锁库存。`INPATIENT_RESERVATION_NOT_FOUND` 只在预留不存在或已释放时出现。`INPATIENT_DRG_NOT_ARCHIVED` 表示核定只针对归档冻结分组。结果未知先查同operation原receipt，保留原输入与幂等键，不换key重做。

## 分组记录核对与按需解释

无需先开启持续跟进，读取本次住院的三类确定性核对：实际 PCI 与首页所选主操作、正式分组与已有计划推演的差异，以及分组缺项或编码不兼容。`sources` 保留原记录身份、展示和页面目标，按 `issues[].evidence` 逐项核对；不同主操作可有不同病组，实际 PCI 不表示应自动将它设为主操作。`paymentStatus=missing` 表示分组成功但支付参数缺失，金额暂不可估；不能当作分组失败、零支付或患者医保待遇。

`status=frozen` 时读取 `frozenGrouping` 的原病组、规则身份及 `paymentEstimate`，`simulation` 保持 `null`；支付状态沿原冻结结果，不用当前规则或参数补算。归档未形成冻结分组时，`frozenGrouping=null`，`missing` 提供自然语言缺项；独立预分组请求仍通过结构化 `error.code=DRG_FROZEN_RESULT_MISSING` 识别该状态。保留归档只读并回原记录核实，不能据此重新派发解释；字段与文字合同见[临床业务流程](../../../../docs/architecture/clinical-workflows.md#直接分组记录核对)。

```bash
clinmesh inpatient drg-record-checks --admission-id <admission-id>
clinmesh inpatient drg-record-explanation --admission-id <admission-id>
clinmesh inpatient explain-drg-records --input @drg-record-explain.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.drg.record-checks.explain --idempotency-key <key>
```

前两条查询不派发模型。医生需要解释时先读取核对 `fingerprint` 与解释 `version`，再按现有授权提交；有效结果及已成功模型步骤复用。`drg-record-explain.json` 的合成示例，首次提交前替换为当前读回的住院、指纹与版本：

```json
{
  "admissionId": "synthetic-admission",
  "expectedFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "expectedVersion": 0
}
```

`INPATIENT_DRG_EXPLANATION_CONFLICT` 表示提交时版本或依据变化，`INPATIENT_DRG_EXPLANATION_STALE` 表示原依据或授权失效；刷新核对和解释状态，再审阅当前依据，旧解释不作为当前结论。`unknown` 或 `MODEL_OUTCOME_UNKNOWN` 先查询原尝试用量与 Command receipt，保留原输入和幂等键，不换键重发；`blocked` 核对现有权限、配置及用量控制，沿原任务恢复。`failed` 或模型不可用时仍使用规则结果回原页面核实。解释只整理当前岗位可见的问题及来源，不更改首页、诊断、报告已阅、费用或分组，归档只读。原后台复查、岗位待办和交接继续使用下节入口。

## 术后核查、岗位待办与归档交接

```bash
clinmesh inpatient drg-review --admission-id <admission-id>
clinmesh inpatient drg-review-todo --input @drg-todo.json --idempotency-key <key>
clinmesh inpatient drg-review-handoff --input @drg-handoff.json --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.drg.review.todo.act --idempotency-key <key>
clinmesh command receipt get --operation-id inpatient.drg.review.handoff --idempotency-key <key>
```

`drg-review` 对本次住院受支持的已完成实际 PCI 术式，以及已有术前确认依据或历史确认待核实记录关联的申请，使用本手术的原确认数量比较额外、未使用、非计划产品及真实更正。单次清单已确认后，无需再调用 `confirm-drg-plan`；原持续跟进计划来源继续兼容。材料与财务差异按当前 Epoch 的正式事实直接复查并更新岗位待办，无需开启跟进，原模型 Grant 撤销也不阻断后来合法更正后的规则复查；模型分析仍受各自有效授权约束。不同手术的问题独立保留；没有本手术确认依据的独立造影等不要求 PCI 耗材计划，其正式事实仍由原 owner 保存。材料有效使用、原费用与合法冲正由原 owner 提供，正式分组与后续已有治疗计划费用复用原推演，不凭耗材数量提高病组。读取保留审计；收费员只收到财务待办和正式收费，不返回诊断、参数、`planBases` 临床详情或模型解释。

读取 `planBases` 时按 `requestId` 核对本手术：`confirmed` 使用 `effectiveReference` 指向的确认，并从 `history` 回查来源、版本、确认人和时间、冻结材料快照及取代链；`missing` 要求核实原术前记录，`unverifiable` 表示历史确认缺少可核验快照，保持原数量未知。`conflict` 表示两种确认来源并存且无明确跨来源取代关系，按 `plan-conflict` 待办回查双方原记录；不要合并、任选一份或再确认另一来源掩盖冲突。未确认草稿、当前剩余预留、其他手术和实际使用不能回填为术前依据。完整来源及缺证据合同见[术后核查](../../../../docs/architecture/clinical-workflows.md#术后核查与责任交接)。

待办的 `id/version/evidenceFingerprint/ownerRole` 与当前核查 `fingerprint` 来自读取结果。对应岗位用 `in-progress` 记录处理中，`dismiss` 必须附人工无需处理理由，`recheck` 按最新正式业务事实复查。`resolve` 只有问题已被正式事实消除才允许；关闭提示、修改状态或模型自述不能作为解决证据。同 key 同依据不重复，事实已消除的问题再次出现会重新打开。实际记录或账务应在其原业务入口更正，不能在待办中改诊断、用量或金额。

`drg-todo.json` 合成示例；提交前替换为实际读回的身份、版本和指纹，恢复未知结果时保留原文件与幂等键：

```json
{
  "admissionId": "synthetic-admission",
  "todoId": "synthetic-todo",
  "expectedTodoVersion": 1,
  "expectedFingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "action": "in-progress",
  "note": "对应岗位核实原业务事实及来源"
}
```

术后语义解释沿现有生成及独立核验两个模型步骤，逐项引用核查原问题与来源；只有核验支持的解释才作为当前结果发布。规则与待办不依赖模型成功；控制拒绝、核验否决、未知请求及历史已发布结果分别表达。未知请求不自动重发，同依据成功步骤复用；原任务重新开启不重建身份或重置用量。用量的阶段、选型版本、实际使用／更正及分组费用依据触发引用来自服务端真实输入差异。

归档、停止或失权后不再发起新临床分析，当前有效病例岗位通过 `drg-review-handoff` 提交 `admissionId/expectedVersion/note` 收拢已有结果及未解决责任。交接不自动解决待办、不增加出院门禁，不延长旧权限；归档后的财务或核定不能重启临床分析。重新开启同任务会清除旧轮交接标记，历史仍保留。`INPATIENT_DRG_REVIEW_STALE` 要求刷新后重新审阅，`INPATIENT_DRG_TODO_UNRESOLVED` 表示正式事实仍未消除问题；`INPATIENT_DRG_TODO_FORBIDDEN` 拒绝越岗处置。

## 照护团队投影查询与病区单元池边界（`care-team.*`）

住院记录在业务事务内同步维护病区级 `care_team_assignment` 单元池投影：入院登记写入当前病区 `unit-pool`（`active`，同时记录 `organizationId` 与病区 `locationId`）；住院转科接收完成时，原病区 `unit-pool` 转为 `handed-off-readonly`（`readonlyUntil` 为业务时钟 72 小时后的 UTC `Z` 时间戳），目标病区写入新的 `active` `unit-pool`（`sourceKind = 'inpatient-transfer'`）；患者离院（出区／结算／清床）后当前病区 `unit-pool` 保持 `active`。

- 住院医生与病区护士（及授权只读智能体）可通过主归属 `clinmesh-doctor` 的 `care-team.list`（`GET /api/his/v1/care-team/assignments`，命令 `clinmesh care-team list --subject-kind inpatient --subject-id <admission-id>`）查询住院主体的照护团队投影记录。
- 住院按病区单元池共同负责，不提供住院 `care-team.transfer`（`POST /api/his/v1/care-team/actions/transfer`，仅限人类门诊医生用于门诊病例转交，住院医生调用将被 `403 ROLE_NOT_ALLOWED` 拒绝）；跨病区转移继续使用 `inpatient.transfer.*` 流程。

## 无当前就诊的事实采信

住院医生本人可使用主归属 `clinmesh-doctor` 的 `evidence.patient.clinical-fact-verification.record`（`command · high-risk-write`，仅 `human`，需请求级岗位和主体写权限）单独采信未引用事实。输入包含 `patientId`、`subjectKind: patient | care-plan | diagnostic-closure`、`subjectId`、`factId`、`decision`、`expectedSourceVersion` 与可选 `note`；患者主体编号等于患者编号，计划／闭环归属无法解析拒绝（`CLINICAL_FACT_SUBJECT_MISMATCH`），版本漂移拒绝（`CLINICAL_FACT_VERSION_CONFLICT`）。当前住院沿用 `inpatient.clinical-fact-verification.record`；患者级、门诊与住院三个事实采信操作均列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，由医生本人执行；内置助手及全部外部 Agent Grant（包括 `sandbox` `evaluation`）均禁止调用，不能通过审批卡片代为采信。四类自报来源均支持，不以外院标签筛选；未知、未问和非法单位采信后仍不能计算。

医生本人命令：`clinmesh evidence patient clinical-fact-verification record --patient-id <patient-id> --subject-kind patient --subject-id <patient-id> --fact-id <reported-fact-id> --decision verified --expected-source-version 1 --idempotency-key <key> --yes`。回执：`clinmesh command receipt get --operation-id evidence.patient.clinical-fact-verification.record --idempotency-key <key>`。

## 住院待签批变更与智能体草稿提案（`clinical-changeset.*`）

当部署启用 `clinical-proposal` 模块时，住院医生与委托智能体可通过主归属 `clinmesh-doctor` 的 8 个 `clinical-changeset.*` 操作围绕 `inpatient-order`（步次 5，按 `orderAction` 区分 `issue` 开立、`request-stop` 停嘱与 `investigation-issue` 住院检查开立，每条医嘱独立成组）与 `inpatient-discharge`（步次 6，开立出院医嘱，开立与预演时提示未签批的住院医嘱草稿；患者办理离院时自动丢弃未签批草稿留审计并关闭变更 `discharged`）维护住院待签批变更（仍遵守病区单元池访问裁决、修订号并发控制 `CHANGESET_REV_CONFLICT`、过期草稿确认 `CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED`、体格检查边界 `PHYSICAL_EXAM_SOURCE_NOT_ALLOWED`、预演／签批一致性约束 `CHANGESET_PREVIEW_STALE`、`CHANGESET_EXECUTING`、`CHANGESET_FENCING_LOST`、`CHANGESET_ATTENTION_REQUIRED` 与对账冻结守卫 `CHANGESET_GROUP_RECONCILIATION_FROZEN`）。进程中断残留的执行中内部组会在服务端重启时自动标为 `failed` 并进入 `attention-required`；同病区住院医生可对同事留下的内部失败组执行 `colleague-takeover` 接手，若原医生事务实际已提交则接手自动作废并补记 `committed`。住院耗材预计与 PCI 选型的 2 个既有草稿操作不在旧草稿所有权守卫范围内，保持原有契约不受影响。

`clinical-changeset.edit` 的 `set` 和 `upsert-row` 在操作内用 `adoptedFromDraftId` 标明替换、追加或修改采纳的建议。收到 `409 CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED` 后重新读取，医生本人核对更新资料后才可用新幂等键在该操作传 `confirmStale: true`。禁止从 `stale` 自动生成确认。独立手写不传这两个字段，同字段或同行的建议均保留，引用事实仍待核验。

草稿可附独立 `reportedFactReferences: [{ factId, sourceReference, sourceVersion }]` 并保留原 `sourceReferences` FHIR 引用；`clinical-changeset.adopt` / `clinical-changeset.edit` 的医生采纳与引用事实采信在同一事务提交，归属或版本失败整次回滚，`confirmStale` 不绕过事实版本校验。仅提出、预览、丢弃不采信；核验审计记录医生本人，不提供智能体采信工具，也不代替外院身份核对放行。

独立手写不采纳。直接修改预填、替换或追加所选建议时，仅在对应字段传 `adoptedFromDraftId`，联动换算数量不传。编号在目标组内不唯一或字段不符时返回 `409 CHANGESET_REV_CONFLICT`，重新读取并核对后再编辑。

- 读取住院变更：`clinmesh clinical-changeset read --subject-kind inpatient --subject-id <admission-id>`（`clinical-changeset.read`，返回 `changeset: null` 时首次提议使用 `expectedRev: 0`）。
- 住院智能体提案：`clinmesh clinical-changeset propose --input @inpatient-changeset-propose.json --idempotency-key <key>`（`clinical-changeset.propose`，仅 `agent`；规范 `fieldPath` 须使用 `inpatientOrder.` 或 `inpatientDischarge.` 前缀，遇到 `400 CHANGESET_INVALID_FIELD_PATH` 按返回的纠错建议修正）。
- 住院医生编辑、采纳、丢弃与恢复（按组采纳 section 时须传非空 draftIds，仅列已核对项）：`clinmesh clinical-changeset edit --input @inpatient-changeset-edit.json --idempotency-key <key>`、`clinmesh clinical-changeset adopt --input @inpatient-changeset-adopt.json --idempotency-key <key>`、`clinmesh clinical-changeset dismiss --input @inpatient-changeset-dismiss.json --idempotency-key <key>`、`clinmesh clinical-changeset restore --input @inpatient-changeset-restore.json --idempotency-key <key>`（仅 `human`，支持 `inpatient-order` 与 `inpatient-discharge`）。
- 新提议与同组其他建议撞号时返回 `409 CHANGESET_REV_CONFLICT`，重读后更换 `draftId`，使用最新修订号和新幂等键重试。`rowId` 与字段路径或行内容不一致时返回 `400 CHANGESET_INVALID_FIELD_PATH`，核对后重新提交。
- 采纳或编辑旧草稿时若行号冲突，医生核对后逐条丢弃，由助手重新提议。
- 逐条采纳传 `groupId` 和 `draftId`，逐条丢弃传 `groupId` 和 `draftIds`，编辑建议在对应组和字段传 `adoptedFromDraftId`，未指定 adoptedFromDraftId 时不采纳任何建议。同号冲突 `CHANGESET_REV_CONFLICT` 时重读，按 `groupId` 分组核对，同组重号使用重读返回的新编号。修改请求后使用最新修订号和新幂等键。响应丢失时用原键查回执。`CHANGESET_DRAFT_NOT_FOUND` 时刷新条目。
- 住院医生签批前预演、签批与失败组恢复／同事接手：`clinmesh clinical-changeset sign preview --input @inpatient-changeset-sign-preview.json`（`clinical-changeset.sign.preview`，`preview · read`，仅 `human`）、`clinmesh clinical-changeset sign commit --input @inpatient-changeset-sign.json --idempotency-key <key> --yes`（`clinical-changeset.sign`，`command · high-risk-write`，仅 `human`）、`clinmesh clinical-changeset recover --input @inpatient-changeset-recover.json --idempotency-key <key> --yes`（`clinical-changeset.recover`，`command · high-risk-write`，仅 `human`）。

## 第 ② 档住院操作提议与审批（`agent-action.*`）

针对住院相关岗位的第 ② 档非临床事实写入操作（`inpatient.material-estimate.request`、`inpatient.material-estimate.cancel`、`inpatient.drg.reservation.create`、`inpatient.drg.reservation.release`、`inpatient.drg.reservation.replace-batch`、`inpatient.drg.record-checks.explain`、`inpatient.drg.review.todo.act`、`inpatient.drg.review.handoff`、`inpatient.investigation.retry`），智能体可通过主归属 `clinmesh-shared` 的 `agent-action.propose`（需在外部 Grant 的 `--propose-operation` 清单中授权或由内置助手委派）提交带业务理由、`input` 与 `expectedVersions`（参数错误会返回具体 `issue.path`）的提议：

- 住院医生及对应授权岗位可通过主归属 `clinmesh-shared` 的 `agent-action.list`（例如 `clinmesh agent-action list --subject-kind inpatient --subject-id <admission-id> --status pending`）查看本病区访问范围内待批准提议，并通过 `clinmesh agent-action approve --input @action-approve.json --idempotency-key <key>` 与 `clinmesh agent-action reject --proposal-id <proposal-id> --idempotency-key <key>` 完成单条或对 `batch` 模式提议的批量批准（批量包含 `per-item` 提议时返回 `409 PROPOSAL_NOT_BATCH_APPROVABLE`）。
- 住院离院（出区 `inpatient.discharge.depart` 或清床 `inpatient.discharge.clear`）时，服务端自动将该住院记录下全部 `pending` 提议置为 `expired`，后续批准或拒绝返回 `409 PROPOSAL_NOT_PENDING`。

## 每日照料与健康监测合成示例

`inpatient.fluid-io.record`、`inpatient.glucose.record` 与 `inpatient.daily-care.record` 均为受审计床旁高危写入（`high-risk-write`，仅 `human`，支持 `ward-nurse` 与 `inpatient-doctor`），需传当前 `admissionId`、`encounterVersion`、幂等键与 `--yes` 确认；`inpatient.ward-monitoring.read` 与 `inpatient.monitoring.read` 支持只读查询病区全景与单床监测总览。

`fluid-io.json`、`glucose.json` 与 `daily-care.json` 合成示例：

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "direction": "intake",
  "category": "iv-infusion",
  "volumeMl": 500,
  "shiftCode": "day",
  "note": "合成围术期水化补液"
}
```

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "slot": "fasting",
  "valueMmolL": 6.2,
  "note": "合成晨起空腹末梢血糖"
}
```

```json
{
  "admissionId": "synthetic-admission",
  "encounterVersion": "2",
  "entryKind": "shift-handover",
  "shiftCode": "day",
  "nursingLevel": "level-1",
  "dietStatus": "low-salt-low-fat",
  "activityLevel": "bed-rest-with-bathroom",
  "skinStatus": "intact",
  "cathetersAndLines": ["外周静脉留置针"],
  "sbarSummary": "S：合成在院观察平稳。B：基础心率偏缓。A：体征及穿刺处无异常。R：继续按班次复测。",
  "escalateToDoctor": false
}
```
