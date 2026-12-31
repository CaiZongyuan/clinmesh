---
name: clinmesh-doctor
description: ClinMesh outpatient doctor CLI workflows for consultation, diagnosis, Hospital Services, laboratory, imaging and pixel-free functional examination requests, medication conclusions, structured clinical documents, report acknowledgement, correction navigation, and Encounter completion.
---

# ClinMesh Doctor

Read [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md) first. Read [references/clinical-workflows.md](references/clinical-workflows.md) before the first write in a case and before preparing a signature.

Start from the queue and current case DTO; it owns the responsible doctor, current versions, frozen dialogue turns and visible evidence. On an `awaiting-doctor` Synthetic Case, the first consultation question also starts the first visit and binds this Practitioner Role as responsible doctor. Follow the standard outpatient workflow order (`consultation -> record -> diagnosis -> laboratory -> prescription`): complete consultation history collection, sign the initial structured clinical document (`encounter.clinical-document.sign`), and record a non-refuted primary diagnosis (`encounter.diagnosis.confirm`) before formally issuing any outpatient investigation (`encounter.{laboratory,examination,imaging,pathology}-request.issue`) or confirming no medication (`encounter.medication-conclusion.confirm-none`, which accepts `confirmed`, `provisional`, or `unconfirmed` primary diagnosis after specialist same-visit report review safety checks); formal prescription issuance (`encounter.prescription.issue`) still strictly requires a `confirmed` primary diagnosis. Early issuance returns `CLINICAL_DOCUMENT_UNSIGNED` or `DIAGNOSIS_UNCONFIRMED` (HTTP 409) while keeping draft saves and read-only order-set/quality preflight unblocked. Re-read the case after every write because independent lifecycles may advance different resources.

Use `registrationNumber` from the queue or case DTO to identify this visit. A `null` value means the legacy visit number was not recorded; report it as missing. `patient.identifier` identifies the patient and cannot replace the visit number. Preserve the full number when reading, displaying, copying or searching it, including historical formats. Queue items also expose optional `arrivedAt` (visit arrival timestamp) and `payerType` (`social-insurance` | `self-pay`) when available.

```bash
clinmesh doctor queue list
clinmesh doctor queue list --view waiting
clinmesh doctor queue list --view active
clinmesh outpatient case direct-intake --input @direct-intake.json --idempotency-key <key>
clinmesh doctor case get --case-id <case-id>
clinmesh doctor case encounter-review get --case-id <case-id>
clinmesh doctor case history search --case-id <case-id> --source local-completed --page 1 --page-size 10
clinmesh doctor case history read --case-id <case-id> --source local-completed --entry-id <entry-id>
clinmesh doctor consultation participate --input @participation.json --idempotency-key <key> --yes
clinmesh encounter consultation ask --input @question.json --idempotency-key <key>
clinmesh encounter consultation retry-reply --input @reply-retry.json --idempotency-key <retry-intent-key>
```

全院沙盒中，责任医生本人可用 `doctor.consultation.participate` 确认当前就诊的参与方式。仅在本人明确确认后提交 `participation.json`，包含 `caseId`、`encounterId`、`expectedConsultationVersion`、`confirmed: true` 和 `mode`（`simulated-agent`、`face-to-face` 或 `human-roleplay`）。面对面模式下记录真人回答时同时提供 `answer.doctorTurnId` 和 `answer.message`。版本冲突时先重读个案核对待答问题。独立设备仍需管理员本人签发入口。Agent 不得代办。

门诊直入接诊（`outpatient.case.direct-intake`，`risk: 'write'`，`identities: ['human', 'system']`）供授权门诊医生（`outpatient-doctor`）或受控入站数据流系统主体在单事务内创建免挂号费挂号记录（含受控 `intakeSource`）、`Encounter`、`Account`、初始任务、动态绑定目标责任执业角色（`targetPractitionerRoleId`）的医生任务、内核 `clinical_request_context` 与初始问诊记录，直接进入 `awaiting-doctor` 或 `first-visit` 状态且绝不写收费表。该操作禁止向任何外部 Agent Grant（含 `sandbox evaluation`）或内置临床助手开放（返回 `403 OPERATION_IDENTITY_NOT_ALLOWED`）；人类门诊医生仅可为本人岗位创建直入病例，指定他人 `targetPractitionerRoleId` 或提交 `intakeSource: "external-sync"` 均返回 `403 ROLE_NOT_ALLOWED`；`direct-intake.json` 合成示例：

```json
{
  "patientId": "synthetic-patient",
  "patientVersion": "1",
  "departmentId": "department-general-medicine",
  "locationId": "location-outpatient-doctor",
  "intakeSource": "direct-intake",
  "initialStatus": "awaiting-doctor"
}
```

Read `consultation.replyAttempt` and the original Command receipt after an interrupted response. An `executing` attempt keeps its original deadline and model, including when another retry key joins it. The same ask/retry key replays its saved reply or terminal `failed`/`unknown` outcome without new inference. Missing or outdated persona bindings retain `CONSULTATION_CASE_NOT_FOUND` (404) or `CONSULTATION_PERSONA_OUTDATED` (409), respectively, including on replay; restore a valid persona binding before an explicit new retry. Only an explicit clinician retry after termination uses a new retry intent key; follow the [consultation recovery reference](references/clinical-workflows.md#consultation-and-diagnosis) before recovering an unanswered turn.

`MODEL_CONTROL_BLOCKED` (409) preserves the saved doctor question. Read the case and original receipt: a `blocked` reply can resume when model controls recover, using the original model and deadline while its authorization and case remain valid. After termination, an explicit clinician retry uses a new retry intent key. An `unknown` request requires that explicit decision and never resumes merely because controls recover.

`--view waiting` selects cases awaiting first visit or revisit. `--view active` selects first visits, revisit drafts, and cases awaiting reports. Omit `--view` to list both groups. Filtering precedes pagination and the returned total belongs to the selected group. Completed Encounters use `doctor completed-cases list`.

队列和病例详情中的 `presentation: null` 表示没有分诊来源的临床表现，不能推断无症状或生命体征正常。保留病例并读取已有病历、问诊记录等可见证据；不得从 Case Truth 补造主诉、体征或分诊记录。缺失时结构化病历的主诉、现病史和体格检查初始为空，已有持久草稿不受影响。


`reference.diagnoses.search` version 3、`reference.laboratory.search` version 2 与 `reference.medications.search` version 5 允许受信 `inpatient-doctor` 检索同一已安装的诊断、检验及具体药品 Reference Catalog。诊断支持 `conceptId` 精确恢复未确认条目的名称与编码，未知或停用 ID 返回空列表。其中 `reference.medications.search` 支持单字关键词检索，也可通过 `productId` 精确恢复已选药品的具体包装与给药途径（未知或停用 ID 返回空列表），并按剂型与通用名确定性返回 `defaultRouteCode` 与 `allowedRouteCodes`。住院可用性和缺项通过 `inpatient catalog-search` 查询，Reference 身份不直接用于开立。住院诊断确认和医嘱执行遵循 [clinmesh-inpatient](../clinmesh-inpatient/SKILL.md)，不复用门诊病例与支付门禁。

```bash
clinmesh reference diagnoses search --query 高血压 --page 1 --page-size 20
clinmesh reference diagnoses search --concept-id diagnosis:synthetic-hypertension
clinmesh reference medications search --query 阿司匹林 --page 1 --page-size 20
clinmesh reference medications search --product-id synthetic-product-12
clinmesh reference laboratory search --query 血红蛋白 --page 1 --page-size 20
```


同患者出院后可从挂号入口建立独立门诊问诊。病例历史使用上面的 case-scoped 命令；先检索，再用返回的 entryId 读取详情。local-completed 包含当前医生经治的完诊门诊和当前患者的已出院住院摘要；record.kind 为 inpatient 时保留住院日期、正式诊断、已完成手术和报告，以及药物医嘱的剂量、给药途径（`routeCode`）、频次与状态，不当作本次处方。visible-source 只返回物化可见病史，缺失表示未记录；完诊病例库仍只含门诊。

回查在诊或完诊病例用 `doctor case encounter-review get`。按签署版本读取 `recordChanges`，来源为 `unknown` 时标为未知。后台整理和对话见 `agentWorkLog`，建议运行见 `adviceRuns`，按 `revision` 查 `adviceHistory` 中当时的依据。缺失记录标为未知，回顾时禁止触发整理或重新生成建议。

## 知情听写

`voice ambient-scribe` 下的查看、知情与拒绝、隐私暂停、恢复、查体专道和说话人标记仅供当前接诊医生本人操作。助手不得调用、代点或通过 UI 模拟按键。`AMBIENT_SCRIBE_DECLINED` 表示本诊次已拒绝，禁止重试开启；撤回拒绝和重新同意是两个独立的人类操作。

## 下游退回处理

`clinical-changeset.read` 返回原签批组的 `downstreamStatus`、`downstreamStatusSeq`、`downstreamSource`、`downstreamReason` 与 `returnResolution`。未处理的 `returned` 或 `cancelled` 使变更进入 `attention-required / downstream-returned`，阻止完诊；仍可编辑与签批。存在失败或冻结组时先恢复异常组。医院推送和按原幂等键查询的状态只按序号前进。较新状态覆盖前的已处理记录见原组 `returnHistory`，只供回看。重签在途来源失效且医院已受理时保留原键和回执并冻结，医生核实原回执后仅可登记 `confirmed-applied`，不能重发或解除新退回。

医生在原位选择“修改后重签”，将内容复制到新组并用原编辑器核对后签批；原组保持 `committed`，在替代组实际提交的同一事务内记录 `return_resolution=resubmitted` 与新组引用。冻结、排队、失败和结果不明均不解除原退回，恢复确认提交后再关联。医生仅在新组的 patch 中传入从读取结果取得的 `returnSource`（变更编号、原组编号与下游状态序号），后续编辑不重复传。类型、检查类别与医嘱动作须相同；位置和组编号不代表关联。来源失效或已有草稿冲突返回 409 `CHANGESET_GROUP_MISMATCH`，刷新后先处理现有草稿。失败组接手时复制 `returnSource`，最终承接组提交后原退回指向该承接组。签批生成新执行幂等键。

`personal-item.list` 仅供职工使用。只查询当前执业岗位有权处理的本人事项，不接受患者或受理人参数。指定事项键会重新鉴权，已处理、已转交或被新序号替代时返回 404，应刷新列表。提醒不授权签批，也不授予患者访问权。

```sh
clinmesh operations schema personal-item.list
clinmesh personal-item list
clinmesh personal-item list --key <item-key>
```

`changeset-return-edit.json`（仅医生经 `clinical-changeset.edit` 创建重签草稿）：

```json
{"subjectKind":"outpatient","subjectId":"case-1","expectedRev":4,"edits":[{"groupKind":"investigation-batch","investigationKind":"laboratory","returnSource":{"changesetId":"cs-1","groupId":"lab-1","downstreamStatusSeq":2},"operations":[{"kind":"upsert-row","fieldPath":"investigation.items","rowId":"line-1","value":{"catalogItemId":"lab-cbc","indicationCode":"fever"}}]}]}
```

放弃使用 `clinical-changeset.recover` 的 `discard`，`expectedGroupStatus=committed`，记录 `return_resolution=abandoned`，原签批和支付历史保留。未处理退回处方不满足 `medication-conclusion-recorded`，未处理退回检查阻断 `required-reports-acknowledged`，沿用 `ENCOUNTER_COMPLETION_BLOCKED`。仅放弃处方后，仍须另行形成有效用药结论。完诊／离院后的迟到退回只在已完诊视图显示。

```bash
clinmesh clinical-changeset recover --input @changeset-abandon-return.json --idempotency-key <key> --yes
```

`changeset-abandon-return.json`：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "synthetic-case",
  "groupId": "synthetic-returned-group",
  "expectedGroupStatus": "committed",
  "action": "discard"
}
```

## 患者长期专病入组

先查询患者入组与当前责任主体。`doctor.patient.disease-pack-binding.read` 允许有患者读取权限的人类医生及获授权智能体；`confirm` 为 `high-risk-write`、仅人类医生本人确认，智能体包括 sandbox evaluation 均不可代签。患者可读不等于责任主体可写：`responsibility` 使用实际可写门诊／住院主体；无当前就诊时使用已建立的 `patient` 责任，不能凭其他历史就诊、交班只读、护士或管理员任务创建长期管理权。科室与范围启用由服务端核验。

```bash
clinmesh doctor patient disease-pack-binding subject get --patient-id <patient-id> --subject-kind outpatient --subject-id <case-id>
clinmesh doctor patient disease-pack-binding adopt --input @subject-pack.json --idempotency-key <adopt-key> --yes
clinmesh doctor patient disease-pack-binding disable --input @subject-pack.json --idempotency-key <disable-key> --yes
clinmesh doctor patient disease-pack-binding get --patient-id <patient-id>
clinmesh doctor patient disease-pack-binding confirm --input @patient-pack-confirm.json --idempotency-key <confirm-key> --yes
clinmesh command receipt get --operation-id doctor.patient.disease-pack-binding.confirm --idempotency-key <confirm-key>
clinmesh doctor patient disease-pack-binding exit-impact get --patient-id <patient-id> --pack-id <pack-id>
clinmesh doctor patient disease-pack-binding exit --input @patient-pack-exit.json --idempotency-key <exit-key> --yes
clinmesh command receipt get --operation-id doctor.patient.disease-pack-binding.exit --idempotency-key <exit-key>
```

退出长期管理必须先看完整影响，核对患者、包、入组修订及每份计划状态、版本和责任范围。仅具患者长期责任及全部计划写权的人类医生可本人确认；智能体只可获授权读取或定位，不可代点。`patient-pack-exit.json` 合成示例（以实际预览的 revision 和 fingerprint 替换）：

```json
{"patientId":"synthetic-patient","packId":"coronary-cad","expectedRevision":1,"fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","reason":"已完成转诊交接"}
```

`PACK_BINDING_IMPACT_UNAVAILABLE` 或责任不足时停止，不得把未知当空集。`PACK_BINDING_IMPACT_CHANGED` 或 `PACK_BINDING_REV_CONFLICT` 需重新预览并由本人决定；`PACK_BINDING_NOT_ACTIVE` 重读入组。响应丢失先按原键恢复。退出不改变任何就诊选择或有效计划，计划处置另走签批。

`subject get` 返回的 `items[].sourceKind` 为 `legacy-subject` 时，表示从旧病例开关或退出记录转换。`disabled` 只表示该病例停用，不代表患者长期退出。`evidence[]` 中的备注、原因、审计编号和匹配事实编号仅供追溯，不能当作新的医生确认依据。合成输出片段：

```json
{"kind":"legacy-subject","note":null,"reason":"旧病例满足退出条件","auditId":"synthetic-audit","matchedFactIds":["synthetic-fact"]}
```

本次采用与停用独立于长期入组。`subject-pack.json` 仅供责任人类医生填写，按实际患者、主体、范围启用或锁定版本及理由提交：

```json
{"patientId":"synthetic-patient","subjectKind":"outpatient","subjectId":"synthetic-case","packId":"coronary-cad","packVersion":"2026-12-11.r1","expectedRevision":0,"reason":"本次专科评估"}
```

创建传 0，变更先查询当前主体修订。`PACK_BINDING_REV_CONFLICT` 须重读；未知计划／闭环或患者不符返回 `PACK_BINDING_SUBJECT_MISMATCH`，锁定版本不可用返回 `DISEASE_PACK_NOT_FOUND`，不得猜测换版。同意图使用原键恢复。门诊和住院 toggle 也仅人类医生可写，`expectedVersion` 为已读修订；`auto` 解除手工选择并保留锁版，建议须确认才开放阶段。智能体不可代点或执行。

toggle 新写入必须传 `expectedVersion`（创建为 0），缺失或过期均返回 `PACK_BINDING_REV_CONFLICT`。历史未传修订的请求只可用原键和原输入恢复回执。

`patient-pack-confirm.json` 合成示例：

```json
{
  "patientId": "synthetic-patient",
  "packId": "coronary-cad",
  "responsibility": { "kind": "outpatient", "id": "synthetic-case" },
  "expectedRevision": 0,
  "reason": "医生评估需要长期冠心病管理",
  "evidence": [{ "kind": "clinician-assessment", "note": "已核对病史和本次诊疗资料" }]
}
```

核验后原样传递事实编号，factId 最长 512 字符，不可截短。触发建议只能作为附加出处，不能单独证明入组生效。

创建带 `expectedRevision: 0`，已有入组带查询返回的修订号，`PACK_BINDING_REV_CONFLICT` 时重新读取再由医生决定新意图。`clinical-fact` 依据须携带总账的 `factId`、`sourceReference`（`provenance.recordType/recordId`）及 `sourceVersion`，当前未核验、非 present、来源或版本变化返回 `PACK_BINDING_EVIDENCE_INVALID`；主体患者不匹配返回 `PACK_BINDING_SUBJECT_MISMATCH`。输入为封闭 schema，模型不能自报确诊、科室、信任或已确认状态。病例开关独立。退出后重新入组须医生本人使用新键明确 `confirm`，重新核验当前责任、范围和依据，不能由后台复查恢复。

结果未知时保留原输入和原键，使用原操作者及原医生岗位恢复回执；包停用、责任变化或关闭 Epoch 后仍先恢复首次回执，支持跨 Epoch 查询／原键重放，不能把旧回执当作新 Epoch 的入组记录。新意图使用新键并重新核验当前责任。

## Clinical conclusions

Diagnosis and medication conclusions are independent. Save a controlled diagnosis draft and confirm it only when exactly one entry is primary. When a diagnosis is already confirmed, saving and confirming a new draft creates a new revision; re-read the case before downstream medication or completion decisions. In modern Consultation visits, `encounter.prescription.issue` requires an already signed initial structured clinical document (`CLINICAL_DOCUMENT_UNSIGNED`) and a `confirmed` primary diagnosis (`DIAGNOSIS_UNCONFIRMED`), whereas `encounter.medication-conclusion.confirm-none` requires the signed initial structured clinical document, specialist same-visit report review safety line when applicable, and any non-refuted primary diagnosis (`confirmed`, `provisional`, or `unconfirmed`, rejecting zero diagnosis with `DIAGNOSIS_UNCONFIRMED`); once satisfied, later diagnosis or clinical document revision drafts do not revoke ordering eligibility. Then either issue one or more valid prescriptions or explicitly confirm no medication. An Encounter supports multiple outpatient prescriptions: draft up to 32 items in a single batch mixing outpatient hospital pharmacy items from `catalog clinical get` (billed and dispensed in-hospital, exposing `defaultRouteCode`, `allowedRouteCodes`, and optional read-only `packageInsert` summaries that never enter issued snapshots) and national reference products from `reference medications search` (external electronic prescriptions with derived `defaultRouteCode` and `allowedRouteCodes` that satisfy Encounter completion and support withdrawal without creating hospital charges or pharmacy tasks). `encounter.prescription.issue` deterministically auto-splits the draft by source (all hospital pharmacy `western-or-patent` prescriptions first, then national reference `external` prescriptions, at most 5 items per prescription while preserving draft order), returning `prescriptions[]` linked by `batchId`, `batchSequence`, and `batchTotal`. Issued prescriptions are immutable; follow-up prescribing during the same active Encounter creates new independent prescriptions, and safety checks validate every new draft and issuance across all active prescriptions in the Encounter (single-draft duplicates and distinct-drug pharmacological exclusions remain hard-blocked; cross-prescription refills of the same `catalogItemId` emit a yellow confirmation warning `PRESCRIPTION_SAME_MEDICATION_REFILL` and are hard-capped by the visit-wide cumulative quantity limit `PRESCRIPTION_DOSAGE_NOT_ALLOWED`, alongside allergy, diagnosis indication, dosage, and CDS renal red lines). Hospital pharmacy prescriptions open for cashier billing, insurance, and pharmacy review/dispensing immediately upon signing without waiting for Encounter completion, while an unresolved pharmacist return during the visit blocks Encounter completion. Every prescription draft and issued item requires a controlled `routeCode` (`PO | IVGTT | IV | IM | IH | SL | TOP | INH`) within the item's `allowedRouteCodes` and accepts optional `instructions` (e.g. PRN nitroglycerin sublingual repeat limits from `order-set-drafts` `instructionsZh`). Inspect error `code` (`CLINICAL_DOCUMENT_UNSIGNED`, `DIAGNOSIS_UNCONFIRMED`) or `reason` on prescription rejection and recover at the blocking step (`PRESCRIPTION_DIAGNOSIS_UNCONFIRMED`, `PRESCRIPTION_COMBINATION_NOT_ALLOWED`, `PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED`, `PRESCRIPTION_ALLERGY_CONFLICT`, `PRESCRIPTION_DOSAGE_NOT_ALLOWED`, `PRESCRIPTION_ROUTE_NOT_ALLOWED`, `PRESCRIPTION_NO_MEDICATION_RECORDED`, `PRESCRIPTION_DRAFT_STALE`, `PRESCRIPTION_ENCOUNTER_NOT_ACTIVE`); see [medication workflow reference](references/clinical-workflows.md#medication). A signed, undispensed prescription may be withdrawn independently through its own command without affecting sibling prescriptions. Active insurance allocations block withdrawal with `WORKFLOW_CONFLICT`, including zero fund and personal-account benefits that still affect annual deductible accrual. Have the cashier cancel the original insurance settlement through `clinmesh insurance cancel` in the billing skill, then reread current prescription and MedicationRequest versions before withdrawal.

```bash
clinmesh encounter diagnosis draft set --input @diagnosis.json --idempotency-key <key>
clinmesh encounter diagnosis draft set --input @diagnosis-discard.json --idempotency-key <key>
clinmesh encounter diagnosis confirm --input @diagnosis-confirm.json --idempotency-key <key>
clinmesh encounter prescription draft set --input @prescription.json --idempotency-key <key>
clinmesh encounter clinical-quality get --encounter-id <encounter-id> --gate outpatient-prescription
clinmesh encounter prescription issue --input @prescription-issue.json --idempotency-key <key>
clinmesh encounter medication-conclusion confirm-none --input @no-medication.json --idempotency-key <key>
clinmesh encounter medication-conclusion withdraw-none --input @withdraw-none.json --idempotency-key <key>
clinmesh prescription withdraw --input @withdrawal.json --idempotency-key <key>
```

仅可撤回当前接诊中的有效“无需用药”结论。用病例详情的 Encounter 和当前结论填写 `withdraw-none.json`，不从撤回历史取值。若版本冲突，重读病例并重新确认意图。撤回成功后可改开处方或再次确认无需用药。

```json
{"encounterId":"encounter-example","encounterVersion":"3","conclusionId":"conclusion-example","expectedConclusionVersion":1}
```

首版病历可用空字符串暂缓处置和随访。在诊期间，首份报告回传后首次复签须对照回传前最后一版，逐项更新评估、处置和随访。病例详情中的 `clinicalDocument.requiresReportUpdate` 为真时适用。诊断条目用 `verificationStatus` 记录疑似/待查（`unconfirmed`）、初步（`provisional`）、已确认（`confirmed`）或仅用于鉴别的已排除（`refuted`）。仅医生可确认。开处方严格要求 `confirmed` 主诊断（允许症状诊断）；无需用药结论允许任意非排除主诊断（`confirmed`、`provisional` 或 `unconfirmed`），完诊在正式记录无需用药且无专病同诊复核、无未闭合或异常/危急检查、无 CDS 完诊质控警示或未忽略高危专病提示卡时，放行 `provisional` / `unconfirmed` 主诊断（零诊断、缺处置或随访仍阻断）。`evidence` 逐条引用本次报告、已采信外院事实或已签病历段落。遇到依据不可用时重读本次病例和外院采信记录，核对版本后重新提交。

`diagnosis.json` 结构示例，执行前用当前就诊与报告标识及其版本替换合成值。

```json
{"encounterId":"synthetic-encounter","encounterVersion":"3","expectedDraftVersion":2,"entries":[{"catalogItemId":"diagnosis-chest-pain","role":"primary","verificationStatus":"provisional","evidence":[{"kind":"report","reportId":"synthetic-report","version":"2"}]}]}
```

`encounter.diagnosis.draft.set` version 2 accepts empty `entries` to explicitly discard only the unconfirmed diagnosis draft. Read the current case first; retain the original payload and idempotency key if the outcome is unknown, then read its Command receipt before deciding to retry. Confirmed diagnoses remain unchanged. `diagnosis-discard.json`:

```json
{
  "encounterId": "synthetic-encounter",
  "encounterVersion": "3",
  "expectedDraftVersion": 2,
  "entries": []
}
```

## Laboratory and services

独立门诊检验、放射、病理和功能检查申请在保存草稿后，正式签发前必须已完成首版结构化病历正式电子签名（否则以 `CLINICAL_DOCUMENT_UNSIGNED` 拒绝）并已确认至少一条主诊断（否则以 `DIAGNOSIS_UNCONFIRMED` 拒绝）。收费门禁按生效策略执行（仅由范围与配置决定，与世界模式无关）：全院范围启用收费模块且策略为 `required` 时，须审阅当前服务的 `outpatientBilling` 价格、币种、单位、来源和版本（缺价仍可保存草稿，正式开立以 `CATALOG_CONFLICT` 拒绝并保留草稿，刷新目录后重新审阅），开立产生原申请的唯一费用，足额确定资金后才放行；医生页面把检查组保存到临床变更，经底部统一签批正式开立；服务或价格变化时刷新目录后重新审阅。策略为 `external` 或 `waived`（以及专科轻切面 `specialist-lite`）时不出现内置缴费状态：收费模块启用时写入无收费项放行记录并直接入队受理，收费模块关闭时经 `payment-gate-policy` 端口直接放行且不跨模块写收费表。取消、重试和历史免费申请按[独立检查收费与取消步骤](references/clinical-workflows.md#outpatient-investigation-billing-and-cancellation)处理。

Laboratory draft, issue, cancellation, generation retry and report acknowledgement are separate states. Search the current case laboratory catalog before saving a draft; every returned item is an active, doctor-orderable Hospital Laboratory Service carrying its `specimen` and optional structured `specimenContainer` (tube cap color, container name, specimen category, collection requirement, and `mergeable` flag), and all 15 `laboratory-cn` panels and atomic tests ship with positive default synthetic outpatient prices. Use its Hospital Service ID and current versioned report definition. Quantitative result definitions expose optional `criticalMinimum` and `criticalMaximum` bounds, and quantitative report results (including `doctor completed-cases get`) expose an optional boolean `critical` flag separate from `interpretation`. A global Reference Concept is terminology, not an orderable service, and cannot be submitted as the catalog item. Only acknowledge a signed current report. Report correction requires an administrator `evaluation` Grant in `sandbox` (or a human administrator session), recomputes `interpretation` and `critical` against the frozen definition, and creates a new immutable report chain. Other Hospital Service order and completion operations use their current ServiceRequest versions.

保存草稿或签发返回 `LABORATORY_GENERATION_UNSUPPORTED` 时，该病例缺少所选检验的结果底账，不要重复提交同一开单。已有申请的 `generationError.code` 为 `INVESTIGATION_TRUTH_INCOMPATIBLE` 时，精确病例真值与冻结报告定义不兼容；该错误与 `INVESTIGATION_UNSUPPORTED` 均不能重试，可按当前申请版本取消。`INVESTIGATION_OUTPUT_INVALID`、`AI_TIMEOUT` 和 `AI_REQUEST_FAILED` 仍可按当前版本重试生成，也可取消。旧 `INVESTIGATION_OUTPUT_INVALID` 单位冲突申请可以重试，由当前解析规则换算或重新分类；申请继续使用原冻结服务。取消只适用于 `issued` 或 `generation-failed`，仍须使用当前版本与新的幂等键。

模型控制拒绝时保留有效检验待办，控制恢复后接续。`MODEL_OUTCOME_UNKNOWN` 表示派发结果未知，停止自动重发；医生明确决定后才使用 `laboratory-request retry-generation`，不通过重复开单恢复。

```bash
clinmesh doctor case laboratory-catalog search --case-id <case-id> --query <term>
clinmesh catalog clinical get
clinmesh encounter laboratory-request draft set --input @laboratory.json --idempotency-key <key>
clinmesh encounter laboratory-request issue --input @laboratory-issue.json --idempotency-key <key>
clinmesh laboratory-request cancel --input @laboratory-cancel.json --idempotency-key <key>
clinmesh laboratory-request retry-generation --input @laboratory-retry.json --idempotency-key <key>
clinmesh laboratory-report correct --input @report-correction.json --idempotency-key <key>
clinmesh service order --input @service-order.json --idempotency-key <key>
clinmesh service complete --input @service-completion.json --idempotency-key <key>
```

## Functional examination requests

ECG（12 导联心电图）、TTE（经胸超声心动图）和甲状腺及颈部淋巴结彩色多普勒超声使用 `examination` 独立申请。先查当前病例服务目录，保存服务与指征草稿，再用草稿当前版本签发。收费员按原费用收款或办理医保，足额确定资金后才执行。报告只读，以冻结的 `findings`、`impression` 和 `results` 提供文字与结构化结果。甲状腺超声缺少预置仿真结果时，申请进入 `generation-failed` 并返回 `INVESTIGATION_UNSUPPORTED`，可按原申请办理取消。

作者定义病例必须提供完整精确真值；普通 Synthea 成人病例缺少完整精确真值且存在心血管阳性事实时，申请进入 generation-failed，不会补造正常报告；INVESTIGATION_TRUTH_INCOMPATIBLE 与 INVESTIGATION_UNSUPPORTED 先保留原失败事实并重新评估检查需求，不通过重复开单绕过。其他可恢复执行故障按当前 Task 与申请版本重试原申请，保留原费用与结果快照。已签发报告（`final` / `amended` / `corrected`）由医生在工作台阅读，签批或完诊时复核。报告更正（`examination-report correct`）属 `high-risk-write`，只允许人类管理员按当前最新已签报告编号提交完整的更正后报告内容与原因，产出状态为 `corrected` 的新报告并要求重新确认。取消与资金冲突按[共享收费与取消步骤](references/clinical-workflows.md#outpatient-investigation-billing-and-cancellation)处理。

```bash
clinmesh doctor case examination-services list --case-id <case-id>
clinmesh encounter examination-request draft set --input @examination-draft.json --idempotency-key <key>
clinmesh encounter examination-request draft delete --input @examination-draft-delete.json --idempotency-key <key>
clinmesh encounter examination-request issue --input @examination-issue.json --idempotency-key <key>
clinmesh examination-request cancel --input @examination-cancel.json --idempotency-key <key>
clinmesh examination-request retry --input @examination-retry.json --idempotency-key <key>
clinmesh examination-report correct --input @examination-correction.json --idempotency-key <key> --yes
```

`examination-draft.json`（使用当前目录中的 serviceId）：

```json
{
  "encounterId": "synthetic-encounter",
  "encounterVersion": "3",
  "expectedDraftVersion": 0,
  "serviceId": "examination-ecg-12-lead",
  "indication": "活动后心悸，明确心律及传导情况"
}
```

门诊医生在工作台打开报告全文后，当前版本进入已查看待复核。签批时核对报告清单，完诊一并复核剩余报告。命令行读取不记录查看。

`examination-correction.json`（仅管理员按最新已签报告编号提交完整更正后报告内容与原因）：

```json
{
  "requestId": "synthetic-examination",
  "expectedRequestVersion": 5,
  "diagnosticReportId": "synthetic-report",
  "diagnosticReportVersion": "1",
  "reason": "复核心电图原始记录后更正心室率",
  "conclusion": "窦性心律，未见明显 ST-T 改变。",
  "results": [
    {
      "code": "ventricular-rate",
      "display": "心室率",
      "value": 76,
      "unit": { "system": "http://unitsofmeasure.org", "code": "/min", "display": "次/分" },
      "referenceRange": { "low": 60, "high": 100, "text": "60-100 bpm" },
      "interpretation": "normal"
    }
  ]
}
```

## Imaging requests

放射申请（胸片、胸部 CT 平扫）与检验申请共用同一套状态，但使用各自的草稿和操作；检验操作不能作用于放射申请。先读取当前病例的放射服务目录：`available: false` 表示本院当前未开展该检查，与病例病情无关，签发会以 `CATALOG_CONFLICT` 拒绝。草稿只包含服务和检查指征；正式开立冻结门诊价目并生成原费用，由收费员收款，足额确定资金后系统受理原申请。

申请状态为 `generation-failed` 时本次检查没有取得结果，不会有报告：`IMAGING_RESULT_UNAVAILABLE` 表示该病例没有可用影像，`IMAGING_RESULT_FAILED` 表示系统连续执行失败；两者都可按当前申请版本重试或取消，重试不会改变已固定的影像。报告包含检查技术、所见、印象和本院检查标识，CLI 不提供影像像素；需要阅片时在医生工作台打开影像（启用可选 `medical-spatial` 插件时，`medical-spatial.study-session.create` 仅限人类医生／病区护士在工作台打开胸部 CT 只读三维 MPR，`medical-spatial.study-ai-advisory.run` 仅限人类医生／病区护士在 Zone 2 隔离缓存生成供只读展示的 AI 3D 辅助重建建议，`medical-spatial.study-research-handoff.create` 仅限人类医生／病区护士将已授权胸部 CT 一键桥接至 `/imaging` 科研工作台开展 AI 分割与 3D 表面重建，三者均属于零像素人类专属操作，智能体不得调用或申领授权）。签署复核返回 `IMAGING_STUDY_UNAVAILABLE` 时等待影像恢复后重新核对。报告更正需要管理员在 `sandbox` 下的 `evaluation` Grant（或人类管理员会话），只能选择同一检查另一份已核对的报告内容，更正后当前报告需要重新确认。

```bash
clinmesh doctor case imaging-services list --case-id <case-id>
clinmesh encounter imaging-request draft set --input @imaging.json --idempotency-key <key>
clinmesh encounter imaging-request draft delete --input @imaging-draft-delete.json --idempotency-key <key>
clinmesh encounter imaging-request issue --input @imaging-issue.json --idempotency-key <key>
clinmesh imaging-request cancel --input @imaging-cancel.json --idempotency-key <key>
clinmesh imaging-request retry --input @imaging-retry.json --idempotency-key <key>
clinmesh imaging-report correct --input @imaging-correction.json --idempotency-key <key>
```

## Pathology consultation requests

乳腺切片病理会诊面向既往做过乳腺手术的患者：患者携带既往手术的 H&E 切片，由本院病理科出具会诊报告。它与检验、放射申请共用同一套状态，但使用各自的草稿和操作；检验和放射操作不能作用于病理申请。先读取当前病例的会诊服务目录：`available: false` 表示本院当前未开展，与病例病情无关；`sourceProcedures` 是该病例可见既往病史中可以送检的手术。草稿包含服务、`sourceProcedureReference`（取自 `sourceProcedures` 的 `sourceReference`）和会诊目的；所选手术不在清单内时以 `PATHOLOGY_SOURCE_PROCEDURE_UNAVAILABLE` 拒绝。同一服务同时只能有一条进行中的会诊。

申请受理表示已收片，开始表示阅片中。状态为 `generation-failed` 时本次会诊没有取得结果，不会有报告：`PATHOLOGY_RESULT_UNAVAILABLE` 表示该病例没有可用切片，`PATHOLOGY_RESULT_FAILED` 表示系统连续执行失败；两者都可按当前申请版本重试或取消。报告包含标本信息（所选既往手术、切片数量、染色）、镜下所见、病理诊断、既有免疫组化结果和备注，CLI 不提供切片像素；需要阅片时由医生在工作台打开切片。签署复核返回 `IMAGING_STUDY_UNAVAILABLE` 时等待切片恢复后重新核对。报告更正需要管理员在 `sandbox` 下的 `evaluation` Grant（或人类管理员会话），只能选择同一切片另一份已核对的报告内容，更正后当前报告需要重新确认。

```bash
clinmesh doctor case pathology-services list --case-id <case-id>
clinmesh encounter pathology-request draft set --input @pathology.json --idempotency-key <key>
clinmesh encounter pathology-request draft delete --input @pathology-draft-delete.json --idempotency-key <key>
clinmesh encounter pathology-request issue --input @pathology-issue.json --idempotency-key <key>
clinmesh pathology-request cancel --input @pathology-cancel.json --idempotency-key <key>
clinmesh pathology-request retry --input @pathology-retry.json --idempotency-key <key>
clinmesh pathology-report correct --input @pathology-correction.json --idempotency-key <key>
```

## Document and completion

`menstrualHistory`（月经史）和 `obstetricHistory`（孕产史／妊娠史）为自由文本，各最多 4,000 字。草稿允许留空；签署和正式修订按 `doctor case get` 返回的 `clinicalHistory.requiredFields` 执行动态必填，`reason` 说明适用原因。普通门诊可留空；适用女性专科初诊要求两项。未知上下文提示医生核实，不由 Agent 根据流程步骤、挂号收费类型、年龄或科室名称猜测；文书初诊／随访分类仅负责医生可操作，Agent 只读。`WORKFLOW_CONFLICT` 的 `CLINICAL_HISTORY_REQUIRED` 原因表示须询问并如实补充这两项，再重新预览签署或提交修订。未初潮、已绝经、从未妊娠或情况不详均可用实际询问后的文字记录；不得根据年龄、性别或婚姻状况补写正常、阴性病史或当前未孕。保存完整草稿和修订时保留这两个字段，读取旧文书不得补写缺失内容。

下面是合成患者已核对后的 `document.json` 示例，供上面的 draft set 与 revise 命令使用；实际填写须替换为已保存来源支持的正文。

```json
{
  "chiefComplaint": "头晕一周。",
  "historyOfPresentIllness": "患者自述站立时头晕。",
  "menstrualHistory": "患者自述已绝经，具体年龄记不清。",
  "obstetricHistory": "患者自述孕2产2。",
  "physicalExamination": "医生查体：神志清楚。",
  "assessment": "头晕原因待查。",
  "disposition": "继续核实病史。",
  "followUp": "加重时及时就诊。"
}
```

`familyHistory`（家族史）与 `allergyHistory`（过敏史）各最多 4,000 字，可缺失或留空，表示未记录，签署不要求补齐。读取旧草稿或文书时保留缺失状态；不得自动填“无”。医生可将患者自述直接记录到这两个字段。过敏史文本不创建正式 AllergyIntolerance，也不替代正式用药过敏校验。保存和修订完整文书时保留当前两字段；清空使用空字符串。

Use independent lifecycle Commands. A document preview binds the current draft and versions; sign from that preview, and revise a signed document by creating a new revision. While the Encounter remains `in-progress` after initial signing, `encounter.clinical-document.draft.set` (version 7) saves post-sign revision drafts (such as auxiliary examination summaries or updated assessment/disposition/follow-up) without revoking initial signing eligibility; any uncommitted field difference relative to the latest signed Composition blocks `encounter.complete` under `no-pending-drafts` until committed via `clinical-document.revise` (version 4) or reverted to the latest signed content. Document signing never completes the Encounter. Read the completion preview, resolve every blocking condition, then submit Encounter Completion with the current Encounter version. Do not use combined revisit, combined signing/completion or old laboratory-order entrypoints.

Draft saves accept empty fields while collecting history; keep required keys and read the current draft version before saving. Preserve field text exactly, including whitespace and punctuation. An identical save advances the draft version. History fields `familyHistory`, `allergyHistory`, `menstrualHistory` and `obstetricHistory` allow empty or missing draft values meaning not recorded; `menstrualHistory` and `obstetricHistory` follow the server `clinicalHistory.requiredFields` policy when signing or revising.

A valid cancel-only Agent Grant can cancel a signing preparation (`encounter.clinical-document.sign.cancel` is the sole `command` operation retaining `identities: ['agent', 'human']`, so an `assist` Grant may invoke it in `sandbox` or `live`), while `outpatient.case.direct-intake` has `identities: ['human', 'system']` (outpatient doctors and inbound data-feed system principals; never callable by Agents). All other doctor `mode: 'command'` and `mode: 'draft'` writes have `identities: ['human']`, so direct Agent CLI writes require an explicit `evaluation` Grant in `sandbox` (before sending business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`; `assist` Grants reject issuance or allowlisted writes with `403 OPERATION_IDENTITY_NOT_ALLOWED` and ungranted calls with `403 OPERATION_NOT_ALLOWED`; in `live`, `evaluation` tokens fail with `401 AGENT_TOKEN_INVALID`, and `sandbox`-only `encounter.consultation.{ask,reply.retry}` reject locally at exit code `3` and at the server gateway with `403 OPERATION_WORLD_NOT_ALLOWED`). Recovery remains bound to that exact Grant. Follow the [clinical workflow reference](references/clinical-workflows.md#clinical-document-and-completion) for preparation, cancellation and receipt recovery.

`encounter.completion.preview` 与 `encounter.complete` 经**用药结论端口**（内置提供方覆盖本院处方／国家外延处方或无需用药结论；关闭药房且启用 `clinical-proposal` 时，由外部签批指令提供方识别已签批外部处方或无需用药并参与门禁，未启用 `clinical-proposal` 时默认不阻断）与**报告闭环扩展点**（内置提供方覆盖报告已出且已阅，预留在途检查结果闭环任务扩展点）评估两档完诊门禁：当仅缺 `medication-conclusion-recorded` 且无处方草稿与严格档阻断时，预览额外返回 `canConfirmNoMedication: true`。

```bash
clinmesh encounter clinical-document draft set --input @document.json --idempotency-key <key>
clinmesh encounter clinical-document sign preview --input @document-preview.json --idempotency-key <key>
clinmesh encounter clinical-document sign commit --input @document-sign.json --idempotency-key <key>
clinmesh encounter clinical-document sign cancel --input @document-cancel.json --idempotency-key <cancel-intent-key>
clinmesh clinical-document revise --input @document-revision.json --idempotency-key <key>
clinmesh encounter completion preview --encounter-id <encounter-id>
clinmesh encounter clinical-quality get --encounter-id <encounter-id> --gate outpatient-completion
clinmesh encounter complete --input @completion.json --idempotency-key <key>
```

Read completed cases through their separate read model; it contains formal facts and revision timelines, not editable drafts. Completion is established when the Encounter leaves the active doctor queue and appears in the responsible doctor's completed-case library. Billing, dispensing and Scenario Run completion remain separate downstream responsibilities.

```bash
clinmesh doctor completed-cases list
clinmesh doctor completed-cases get --case-id <case-id>
```

负责门诊医生可按 [住院工作流](../clinmesh-inpatient/SKILL.md)开住院证，交登记员转收。

## Clinical risk assessment, deterministic clinical scores, guideline topics, and order set templates

接诊后用 `outpatient.previsit.read` 读取当前病例的诊前小结。有 `handoff` 时以交出版本 `handoff.visitFacts` 为准，先读 `priority` 和 `questions`，`reviewed` 为 false 时标记患者未核对，`unasked` 中的事实需补问。核对 `respondent` 和 `sources`，将 `unresolved` 留作当面补问。红旗先处理，待采信的自述不可直接计入评分或红线。接诊前出现 `WORKFLOW_CONFLICT` 时等医生接诊，权限拒绝时停止读取。

门诊医生可按当前 `Encounter` 版本与 `expectedRevision` 显式录入受审计 `Clinical Risk Assessment`（`killipClass`、`cardiacArrestOnAdmission`、`anginaEpisodes24h`、`stSegmentDeviation`、`aspirinUsedLast7Days`、`smokingStatus`、`familyHistoryPrematureCad`、`knownCoronaryStenosisGe50`、`priorBleedingHistory`）；未传字段保留既有值或未记录语义，不推断默认阴性。通用床旁问答清单可通过 `doctor case bedside-questionnaire get` 按当前已激活专病包动态聚合并去重（未询问项目呈现 `没问到` / `not-asked`），门诊返回的 `packMissing` 恒为空（床旁缺项只在住院提示），通过 `doctor case bedside-questionnaire record` 按版本录入答案并保持与 9 项专病风险评估双向同步。`catalog disease-packs list` 返回已注册 v2 专病包的 `formatVersion`、`publisher`、`trustLevel`、`contentHash`（及等值兼容别名 `fingerprint`）、`status`、`packType`、`supportedTasks` 及可选的进程内只读算子故障降级状态 `degradation`（不入库、不改 `contentHash`）；`doctor case disease-packs list` 同样在只读评估结果中附带可选 `degradation`（含降级算子、原因与时间），而 `doctor case disease-packs toggle` 写命令响应与持久化回执不含 `degradation`；`catalog concept-vocabulary get` 支持按 `--as-of`（`YYYY-MM-DD` 或带时区偏移 ISO 时间戳）、`--hospital-id`、`--pack-id` 与 `--query` 读取三层受控概念词表及 `approved + exact` 资格认定与检索同义词扩展（仅临床与护理/病案岗位只读访问，其余返回 `ROLE_NOT_ALLOWED`）。仅当前病例责任医生可调用 `doctor case clinical-scores get`、`doctor case guideline-topics get`、`doctor case order-set-drafts get`、`doctor case disease-packs knowledge` 与 `encounter clinical-quality get`（非责任医生返回 `ROLE_NOT_ALLOWED`），且上述临床读接口返回所属专病包来源元数据（可选 `packId`、`packVersion`、`sourcePacks`）：`doctor case disease-packs knowledge` 支持 `--as-of <YYYY-MM-DDTHH:mm:ss+08:00>`（带时区偏移完整时间戳，无对应时点快照返回 `404 KNOWLEDGE_SNAPSHOT_NOT_FOUND`）、`--include-retired` 与 `--recheck-latest`，处于 `auto-verified` 状态的专题/主张显式标为 `试用版` 并强制附带 `未经医生审核` 状态提示，原文锚点失配或来源撤回立即停用；`clinical-scores get` 从当前就诊已落库客观记录计算六项确定性算子（`ckd-epi-2021-egfr`、`cockcroft-gault-crcl`、`grace-acs`、`timi-ua-nstemi`、`precise-dapt`、`ascvd-ldl-target`），缺项返回 `status: 'incomplete'` 与具体 `missingInputs`；`guideline-topics get` 同步读取已注册 `Guideline Topic`（`acute-chest-pain-acs`、`coronary-revascularization-indication`、`pci-stent`、`contrast-kidney-hydration`、`cad-dapt-and-secondary-prevention`、`t2dm-renal-medication`）经 SHA-256、物理页码与片段完整性核验的原文段落、限定语及当前患者客观指标与缺项，不发起模型请求，来源缺失、撤回、页码片段残缺、人群隔离或超出 48 KiB 预算时返回 `status: 'unavailable'` 与原因；`catalog order-set-templates list`（operation v3）查询共享版本指纹的六套 `Order Set Template`（`chest-pain-stat-workup`、`cad-admission-baseline`、`cin-perioperative-hydration`、`cad-pci-secondary-prevention`，以及住院专用的 `pci-postop-standard`、`general-surgery-postop-standard`），`doctor case order-set-drafts get` 按患者有效确认药物过敏、`ckd-epi-2021-egfr` 与分诊结构化体征预筛门诊适用组套（传入仅限住院的模板返回 `WORKFLOW_CONFLICT` 与 `reason: ORDER_SET_SCOPE_NOT_APPLICABLE`），缺少体征或肾功输入时标为 `needs-review`（`pending-verification`）而不按正常值处理，调用本身零正式副作用，返回的 `ready`／经核实的候选沿既有检验、功能检查和处方草稿与签发命令完成开立。

```bash
clinmesh catalog order-set-templates list --scope outpatient
clinmesh catalog disease-packs list
clinmesh catalog disease-packs list --subject-kind outpatient --subject-id <case-id>
clinmesh catalog concept-vocabulary get --as-of 2026-08-24
clinmesh doctor case bedside-questionnaire get --case-id <case-id>
clinmesh doctor case bedside-questionnaire record --input @bedside-questionnaire.json --idempotency-key <key>
clinmesh doctor case previsit get --case-id <case-id>
clinmesh doctor case clinical-scores get --case-id <case-id>
clinmesh doctor case clinical-fact-ledger get --case-id <case-id> --as-of 2026-08-24T10:00:00+08:00
clinmesh doctor case clinical-fact-verification record --input @fact-verification.json --idempotency-key <key> --yes
clinmesh doctor case guideline-topics get --case-id <case-id> --topic-id acute-chest-pain-acs
clinmesh doctor case order-set-drafts get --case-id <case-id> --template-id chest-pain-stat-workup
clinmesh doctor case disease-packs list --case-id <case-id>
clinmesh doctor case disease-packs toggle --input @disease-pack-toggle.json --idempotency-key <key>
clinmesh doctor case disease-packs task-readiness --case-id <case-id> --pack-id <pack-id> --task-id <task-id>
clinmesh doctor case disease-packs task-facts --case-id <case-id> --pack-id <pack-id> --task-id <task-id>
clinmesh doctor case disease-packs authorize-tool --case-id <case-id> --pack-id <pack-id> --operation-id <tool-operation-id>
clinmesh doctor case disease-packs knowledge --case-id <case-id> --pack-id <pack-id> --as-of 2026-08-24T10:00:00+08:00 --recheck-latest
clinmesh doctor case clinical-prompts get --case-id <case-id> --timing encounter-open
clinmesh doctor case clinical-prompts dismiss --input @clinical-prompt-dismiss.json --idempotency-key <key>
clinmesh encounter risk-assessment record --input @risk-assessment.json --idempotency-key <key>
clinmesh command receipt get --operation-id encounter.risk-assessment.record --idempotency-key <key>
```

门诊提示的生命周期时点仍使用 `encounter-open`、`order-draft-select`、`order-sign`、`encounter-complete`、`discharge`、`report-arrived`；专科动作使用 `timing=action` 与包声明的 `actionContext: { actionId, contextKey }`。上下文只引用平台已登记动作，不能创建写能力；未登记、未声明或主体不匹配返回 `INVALID_INPUT`，住院动作不可用于门诊查询。HTTP 查询中的 `actionContext` 编码为 JSON，CLI 对象输入使用 `--input @file`。忽略动作卡时携带同一上下文，旧提示与审计按原引用读取；旧 `pci-plan` 请求仅用原幂等键恢复已有回执，不能发起新写入。

`disease-packs list` 的 `comparisons` 与 `clinical-prompts get` 在 `encounter-open` / `report-arrived` 返回的 `longitudinalComparison.operatorResult` 是包声明驱动的通用 `comparison`：核对 `baseline` / `latest` 的数值、测量时间、共同 `unit` 与 `delta`，并保留包/包版本、`contentHash`、算子版本及 `basedOnFactVersions`。无声明、有效时点不足、单位不可比较或算子故障时不产出比较；仅展示数值与变化，不推断目标或达标，不覆盖医生签批目标。

`clinical-prompts dismiss` 按提示卡风险分层校验并支持可选字段 `ruleOutItemId`（按单条排雷清单项忽略并保持父提示卡处于 `active` 状态，需在 `GET .../clinical-prompts?includeDismissed=true` 下查看已忽略项详情）以及乐观并发字段 `expectedAuditId`（同一提示卡或排雷项已忽略时再次覆盖须传入当前 `auditId`，否则返回 `409` 冲突）：对非阻断 `recognition` 识别提示卡可省略 `reasonCode`/`note` 一键轻量忽略（服务端自动归并默认审计记录 `clinical-judgement` / `已阅识别提示，本次暂不处理`），其余提示卡类别及按 `ruleOutItemId` 逐项忽略仍须提供受控 `reasonCode` 与至少 4 字 `note`（缺失返回 `400 INVALID_INPUT`）；`clinical-prompts get` 仅返回拦截审计计数 `blockedAuditCount`（不回传被安全过滤拦截的卡名或详情），低危免检评分卡通过 `skippableItemCodes` 结构化声明可免检项目编码，且 `ruleOutItems` 携带可选声明/条件提示 `noteZh` 及最近一次部分或已完成结果摘要 `latestResult`（含数值、正常/异常与时间）。其中 `doctor.case.disease-packs.toggle`、`doctor.case.clinical-prompts.dismiss`、`doctor.case.bedside-questionnaire.record`、`encounter.risk-assessment.record`在 `hisOperationCatalog` 中均属 `risk: 'high-risk-write'` 且 `identities: ['human']`（human mode CLI 须传 `--yes`；Agent mode CLI 仅限 `sandbox` 下的 `evaluation` 授权直接写入并省略 `--yes`——CLI 在发业务 HTTP 请求前按固定顺序本地预检 `worldMode`、授权清单与 `purpose`，不符时以退出码 `3` 拒绝并不发业务请求，与服务端网关一致：清单外返回 `OPERATION_NOT_ALLOWED`，`assist` 授权签发或清单内写操作返回 `OPERATION_IDENTITY_NOT_ALLOWED`，`evaluation` 令牌在 `live` 失效返回 `401 AGENT_TOKEN_INVALID`；内置临床助手会 Park 挂起等待医生一键确认；可选代码执行默认关闭，开启后仅允许编排只读查询（`mode: 'query'`），所有草稿、预检与写入操作均仅允许模型直接调用），而 `encounter.clinical-document.sign.cancel`（仅撤回尚未消费的签署准备，为唯一保留 `identities: ['agent', 'human']` 的写命令）及草稿保存、预检与重试操作保持 `risk: 'write'`（其中草稿与其余 `command` 写操作同样仅限 `sandbox` 下的 `evaluation` 授权直接写入，只读 `query` 与 `preview` 保持 `['agent', 'human']`）。

`bedside-questionnaire.json` 不详合成示例（用受信病例和版本替换占位值）：

```json
{
  "caseId": "<case-id>",
  "encounterVersion": "1",
  "expectedRevision": 0,
  "answers": [
    { "code": "smoking-status", "presence": "unknown" },
    { "code": "angina-episodes-24h", "presence": "unknown" }
  ]
}
```

已问但答不清用 `presence: "unknown"`，不携带布尔、数值或文本答案；原始回答文字保留在原出处。省略标记且答案为空仍为 `not-asked`（尚未询问），明确“否”为 `absent`，数值 0 保留其概念语义。不详覆盖旧已知值；清空和补录均产生修订。`encounter risk-assessment record` 也可通过 `questionnaireAnswers` 传同类答案，计算字段为 null；未知与未问在医生核验后仍不参与评分或红线，总账 `unknownCount` 单独统计不详。明确答案须匹配旧风险概念的类型、枚举与数值范围，且仅携带一个非空值；如吸烟状态用 `textValue`，不能用布尔值。矛盾、类型或取值错误均返回 `INVALID_INPUT`，整次写入不改变原事实；核对输入后沿用当前确认、幂等键与冲突恢复流程。

`risk-assessment.json` 合成示例；使用当前受信 `encounterId`、`encounterVersion` 与 `expectedRevision`（初次为 `0`，冲突返回 `WORKFLOW_CONFLICT` 时重读刷新后重试；`priorBleedingHistory` 取 `"spontaneous" | "non-spontaneous" | "negative"`，仅自发性出血计入 PRECISE-DAPT 出血史，外伤或手术出血填 `"non-spontaneous"`）：

```json
{
  "encounterId": "<encounter-id>",
  "encounterVersion": "1",
  "expectedRevision": 0,
  "fields": {
    "killipClass": "I",
    "cardiacArrestOnAdmission": false,
    "anginaEpisodes24h": 1,
    "stSegmentDeviation": false,
    "aspirinUsedLast7Days": true,
    "smokingStatus": "never",
    "familyHistoryPrematureCad": false,
    "knownCoronaryStenosisGe50": false,
    "priorBleedingHistory": "negative"
  }
}
```

## Two-tier clinical quality gates and Clinical Override

`encounter clinical-quality get` runs a read-only preflight check against formal clinical facts (`--gate outpatient-prescription` or `--gate outpatient-completion`) without mutating Encounter state. `encounter prescription issue` (version 7), `encounter complete` (version 3), `hospital-service order` (accepting optional `clinicalOverride`), and outpatient investigation issuance (`encounter laboratory-request issue`, `encounter examination-request issue`, `encounter imaging-request issue`) enforce the two-tier rules atomically inside the Command transaction:

- **Tier 1 safety red lines (`CLINICAL_QUALITY_RED_LINE`, HTTP 409)**: proven `ckd-epi-2021-egfr < 30` with metformin/dapagliflozin (`RENAL_CONTRAINDICATED_MEDICATION`), confirmed allergy conflict (`MEDICATION_ALLERGY_CONFLICT`), exceeding single/daily maximum dose (`MEDICATION_DOSE_LIMIT_EXCEEDED`), or mutually exclusive pharmacology classes (`MEDICATION_CLASS_DUPLICATION`). Red lines reject even when `clinicalOverride` is supplied; adjust or remove the offending medication first.
- **Tier 2 pathway/guideline alerts (`CLINICAL_QUALITY_ALERT`, HTTP 409)**: acute chest pain without signed ECG or troponin before completion (`CHEST_PAIN_WORKUP_INCOMPLETE`), high-risk renally cleared medication (`biguanide`/`sglt2`/`mra`) without recent serum creatinine (`RENAL_CREATININE_MISSING`, strictly distinct from proven `eGFR < 30`), antibacterial medication on viral-only respiratory diagnoses without bacterial indication (`ANTIBIOTIC_WITHOUT_BACTERIAL_INDICATION`), or specialized examination/imaging/service order lacking documented clinical indication criteria (`INVESTIGATION_WITHOUT_INDICATION`, carrying structured `basis: { needZh, foundZh, judgementZh }` and internal `ruleId`). Before issuing an order, `doctor case clinical-prompts get --timing order-sign --catalog-item-id <item-id>` evaluates order indications and surfaces non-blocking `pendingIndications` when prerequisite workup is incomplete or an `indication-alert` card with `indicationBasis` and `ruleId` when criteria are unmet; `disease-packs authorize-tool` also carries `readinessAnnotations` when secondary task facts are missing. Resolve the clinical gap first, or submit a controlled `clinicalOverride` (`reasonCode`, `note` >= 4 chars, `acknowledgedAlerts` covering all current alert codes) with a new idempotency key; same-key replay returns the recorded receipt and `clinicalQuality` summary.

`completion-override.json` synthetic example:

```json
{
  "encounterId": "<encounter-id>",
  "encounterVersion": "4",
  "clinicalOverride": {
    "reasonCode": "external-result-verified",
    "note": "已核对外院急诊心电图与肌钙蛋白阴性原件并记入病历",
    "acknowledgedAlerts": ["CHEST_PAIN_WORKUP_INCOMPLETE"]
  }
}
```

## 患者级临床事实总账与跨期病灶定锚

临床事实总账支持五类主体（`outpatient`、`inpatient`、`patient`、`care-plan`、`diagnostic-closure`）；跨就诊或无单次就诊上下文时可通过 `evidence.patient.clinical-fact-ledger.read`（`GET /api/his/v1/patients/:patientId/clinical-fact-ledger`）按患者读取含 `DiagnosticReport` 修订覆盖链与 `entered-in-error` 立即撤销语义的事实总账（支持 `--subject-kind patient|care-plan|diagnostic-closure` 与 `--as-of`；传入非患者主体或非本人 `subjectId` 时服务端强制校验主体归属与照护团队读权限，不匹配返 `422 CLINICAL_FACT_SUBJECT_MISMATCH`，无权返 `403 ROLE_NOT_ALLOWED`）。

无当前就诊时，`evidence.patient.clinical-fact-verification.record` 供医生本人单独采信未引用事实，属于 `command · high-risk-write`，仅 `human`、`outpatient-doctor` / `inpatient-doctor`，要求请求级岗位、主体写权与 `expectedSourceVersion`。`patient` 主体编号等于患者编号；`care-plan` / `diagnostic-closure` 由 owning 模块解析归属，无法解析返回 `422 CLINICAL_FACT_SUBJECT_MISMATCH`，版本变化返回 `409 CLINICAL_FACT_VERSION_CONFLICT`。患者可读不代表主体可写。患者级、门诊与住院三个事实采信操作均列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，由医生本人执行；内置助手及全部外部 Agent Grant（包括 `sandbox` `evaluation`）均禁止调用，不能通过审批卡片代为采信。四类自报来源保持真实本院／外院标签，均待采信；未知、未问、无效单位与被取代版本采信后仍不能计算。

```bash
clinmesh evidence patient clinical-fact-verification record --input @patient-fact-verification.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id evidence.patient.clinical-fact-verification.record --idempotency-key <key>
```

`patient-fact-verification.json` 合成示例：

```json
{
  "patientId": "<patient-id>",
  "subjectKind": "patient",
  "subjectId": "<patient-id>",
  "factId": "<reported-fact-id>",
  "decision": "verified",
  "expectedSourceVersion": "1",
  "note": "医生核对患者陈述与出处后采信"
}
```

外院资料仅限当前责任门诊医生本人处理。`evidence.document.list` 返回本次挂号的来源和版本，原件只在医生站的资料浮窗检视。`evidence.document.review` 与 `evidence.document.archive` 为 `high-risk-write`。确认无关后，复用列表查询时传入的 `caseId`，连同选中 `documents` 条目的 `documentId` 和数字 `version` 写入 `archive.json`。遇到 `DOCUMENT_CONFLICT` 重新读取，失去责任即停止。仅回放同一意图时复用原键。

```bash
clinmesh evidence document list --case-id <case-id>
clinmesh evidence document review --input @review.json --idempotency-key <key> --yes
clinmesh evidence document archive --input @archive.json --idempotency-key <key> --yes
```

对合成文字报告，责任医生在浮窗打开原件即幂等记录查看事实，核对身份、机构、日期、完整性与原文页码后，可一次性提交 `verify-and-adopt`（同一事务内独立留痕查看、核实、采信 3 项审计事实，失败原子回滚、重放幂等复原），也可分步提交 `verify` 后再明确 `adopt` 或 `ignore`。所见由服务端从原件读取。核实输入示例为 `{"caseId":"case-962","patientId":"patient-962","documentId":"fa234159-b5ab-4801-9c8a-3c55d48876af","version":1,"metric":"external-report-finding","page":2,"decision":"verify"}`。

仅责任医生本人核实原件与患者身份后可执行 `evidence.document.review`。Agent 不得代为采信。合成示例 `review.json` 如下，实际使用本次列表中的版本和患者、病例标识。机构缺失填 null，采信须提供报告日期。更正时传入该指标当前的 factId 作为 previousFactId。忽略本次录入用 ignore。冲突后刷新列表并重新核对，丢失回执时原键原载荷重放。

```json
{"caseId":"case-1","patientId":"patient-1","documentId":"11111111-1111-4111-8111-111111111111","version":1,"metric":"13457-7","value":3.8,"unit":"mmol/L","page":1,"date":"2026-08-23","institution":null,"previousFactId":null,"decision":"adopt"}
```


跨期病灶关联（`clinical_finding_link`）用于记录前后两次不同 `Observation` 之间的确认同一病灶（`confirmed-same`）或明确不同病灶（`distinct`）定锚关系。查询入口 `evidence.finding-link.list`（`GET /api/his/v1/patients/:patientId/finding-links`）对执业医生开放只读并支持 `--limit`（默认 `50`、硬上限 `100`）与 `--offset`（默认 `0`）；写入／改判（`evidence.finding-link.record`）与撤销（`evidence.finding-link.revoke`）在 `hisOperationCatalog` 中为 `risk: 'high-risk-write'` 且 `identities: ['human']`，**仅限执业医生本人（`outpatient-doctor` / `inpatient-doctor`）在工作区确认**，所有智能体与非执业医生角色均会被服务端拒绝（403）。同一对 `Observation`（无论先后顺序）同时最多存在一条 `active` 定锚；改判须传入 `supersedesLinkId`，由服务端在同一事务内先将旧行置为 `superseded` 再插入新 `active` 行；若目标 `Observation` 或来源 `DiagnosticReport`/`DocumentReference` 状态为 `entered-in-error`、`cancelled` 等无效态则拒绝并报 `409 FINDING_REFERENCE_INVALID_STATUS`。

```bash
clinmesh evidence patient clinical-fact-ledger get --patient-id <patient-id> --subject-kind patient --as-of 2026-08-24T10:00:00+08:00
clinmesh evidence finding-link list --patient-id <patient-id> --limit 50 --offset 0
clinmesh evidence finding-link record --input @finding-link.json --idempotency-key <key>
clinmesh evidence finding-link revoke --input @finding-link-revoke.json --idempotency-key <key>
clinmesh command receipt get --operation-id evidence.finding-link.record --idempotency-key <key>
```

`finding-link.json` 合成示例（来源引用支持 `DiagnosticReport/<id>` 或 `DocumentReference/<id>`；改判已有定锚时附带 `supersedesLinkId`）：

```json
{
  "patientId": "<patient-id>",
  "bodySiteConceptCode": "44029006",
  "earlierObservationId": "<earlier-observation-id>",
  "laterObservationId": "<later-observation-id>",
  "earlierSourceRef": "DocumentReference/<external-doc-id>",
  "laterSourceRef": "DiagnosticReport/<local-report-id>",
  "decision": "confirmed-same",
  "note": "左肺上叶同一结节 6 个月复查对照，直径由 6mm 增至 8mm"
}
```

`finding-link-revoke.json` 合成示例：

```json
{
  "patientId": "<patient-id>",
  "linkId": "<link-id>",
  "note": "复核薄层重建后确认前后两处结节位于不同肺段，撤销原定锚"
}
```

## 照护团队查询与门诊病例转交（`care-team.*`）

门诊病例的挂号／直入接诊、首诊认领、转交与完诊均在业务事务内同步维护 `care_team_assignment` 照护团队授权投影：挂号或门诊直入接诊写入挂号科室 `unit-pool`（`active`）；开始首诊（认领）结束该病例 `unit-pool` 并写入 `outpatient-attending`（`active`），与 `outpatient_case_responsibility` 同事务一致；完诊将 `outpatient-attending` 转为 `completed`。

- `care-team.list`（`GET /api/his/v1/care-team/assignments`）：`query · read`，身份 `agent` / `human`，允许岗位 `outpatient-doctor`、`inpatient-doctor`、`ward-nurse`、`followup-nurse`，按 `--subject-kind`（支持 `outpatient`、`inpatient`、`diagnostic-closure`、`care-plan`、`patient`）与 `--subject-id`（可选 `--status`）查询主体的照护团队记录；响应的 `sourceKind` 覆盖门诊／住院既有来源与纵向闭环及随访计划来源（`diagnostic-closure-open`、`orphan-claim`、`care-plan-activation`、`followup-claim`、`escalation-pool` 及 `escalation-takeover`）。纵向主体按备班医生（`backup-doctor`）个人责任层与科室／医院本级纵向单元池（`outpatient-doctor` 与 `followup-nurse` 只读与可认领）裁决，越权返回 `403 ROLE_NOT_ALLOWED`。
- `care-team.transfer`（`POST /api/his/v1/care-team/actions/transfer`）：`command · high-risk-write`，**仅允许人类门诊医生直接调用（`identities: ['human']`、`roles: ['outpatient-doctor']`），严禁任何 Agent（含 `sandbox` `evaluation` 授权）或住院医生调用**；CLI 执行必须显式传 `--yes` 与 `--idempotency-key`，并携带当前生效主诊记录的 `expectedAssignmentId` 做并发校验。
- 目标医生须为同一挂号科室或医院本级机构下生效中的 `outpatient-doctor` 岗位，否则返回 `403 CARE_TEAM_TRANSFER_TARGET_OUT_OF_SCOPE`；记录已变化返回 `409 CARE_TEAM_ASSIGNMENT_CONFLICT`；若存在转交前置阻塞守卫（如待签批变更执行中）将拒绝转交并返回对应冲突码（如 `409 CHANGESET_EXECUTING`）。转交在同一事务内将原主诊置为 `handed-off-readonly`（`readonlyUntil` 为业务时钟 72 小时后的 UTC `Z` 时间戳），为新主诊写入 `active`（`sourceKind = 'manual-transfer'`），并同步更新 `outpatient_case_responsibility`。结果未知时按原幂等键查询回执，禁止换键重发。

```bash
clinmesh care-team list --subject-kind outpatient --subject-id <case-id>
clinmesh care-team list --subject-kind diagnostic-closure --subject-id <closure-id>
clinmesh care-team list --subject-kind care-plan --subject-id <care-plan-id>
clinmesh care-team transfer --input @care-team-transfer.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id care-team.transfer --idempotency-key <key>
```

`care-team-transfer.json` 合成示例：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedAssignmentId": "<active-assignment-id>",
  "targetPractitionerRoleId": "<target-outpatient-doctor-role-id>",
  "reason": "科室同单元池门诊交班"
}
```

## 待签批变更与智能体草稿提案（`clinical-changeset.*`）

当部署启用 `clinical-proposal` 模块时，每个门诊病例（或住院主体）最多维护一份未关闭的待签批变更（`clinical_changeset`），按组类型组织医生内容层、锁定字段集合与智能体草稿层（门诊涵盖 `clinical-note`、`diagnosis-set`、`investigation-batch`、`prescription-sheet`、`medication-conclusion`，其中处方与无需用药共用同一槽位；未启用的纵向组类型 `longitudinal-action` 或未启用主体类别返回 `422 CHANGESET_GROUP_KIND_NOT_ENABLED`）。所有读取与写入均受照护团队访问裁决约束；写操作均须携带幂等键与最新修订号 `expectedRev`（不一致时返回 `409 CHANGESET_REV_CONFLICT`，执行中返回 `409 CHANGESET_EXECUTING`）。

- `clinical-changeset.read`（`query · read`，`agent` / `human`，门诊医生与住院医生）：读取未关闭变更并实时标记引用资料已更新的过期草稿；返回 `changeset: null` 时表示尚无待签批草稿，首次提议必须传 `expectedRev: 0`。
- `clinical-changeset.propose`（`propose · write`，仅 `agent`，门诊医生或住院医生委托岗位）：仅写智能体草稿层，绝不改写医生内容；未锁定字段作为 `fill`、已锁定字段作为 `suggestion`、列表项作为 `list-add` / `list-remove`，同步执行只读静态预检（载荷 schema + 只读临床质控）并随草稿返回。规范 `fieldPath` 必须带前缀：门诊为 `clinicalNote.`（如 `clinicalNote.chiefComplaint`、`clinicalNote.presentIllness`）、`diagnosis.`、`investigation.`、`prescription.`（支持 `instructions`）、`medicationConclusion.`；住院为 `inpatientOrder.`、`inpatientDischarge.`。门诊 investigation-batch 按 investigationKind 选行。检验用目录同一项的 id 作为 catalogItemId，从 allowedIndicationCodes 选择 indicationCode。功能和影像检查用 serviceId、indication，病理用 serviceId、purpose、sourceProcedureReference（必须取自 `doctor.case.pathology-services.list` 返回的 `sourceProcedures[].sourceReference`，禁止猜测）。遇到 400 CHANGESET_INVALID_FIELD_PATH 按返回字段与路径纠错建议核对目录，更正后用新幂等键重提。**体格检查边界**：仅允许携带已记录客观测量来源引用（如分诊生命体征 `Observation/<id>`）与原值的测量草稿，或逐字引用医生提供的同诊次口述查体专道定稿作为 `suggestion`。后者只由医生在中栏逐条核对采纳。普通听写仅限病史相关字段。`ambientSource` 不混用其他引用，缺失专道或失配返回 `422 PHYSICAL_EXAM_SOURCE_NOT_ALLOWED`；版本冲突须刷新供核对，禁止自动重试。合成示例：

```sh
clinmesh clinical-changeset propose --input '{"subjectKind":"outpatient","subjectId":"case-demo","expectedRev":0,"turnId":"turn-exam","proposals":[{"groupKind":"clinical-note","entries":[{"fieldPath":"clinicalNote.physicalExamination","operation":"set","value":"双肺呼吸音清","ambientSource":{"sessionId":"session-demo","seq":0,"streamId":"stream-demo","startMs":10,"endMs":200}}]}]}' --idempotency-key <key>
```
- `clinical-changeset.edit`（`draft · write`，仅 `human`，门诊医生与住院医生）：写入医生内容层并将对应字段路径加锁（清空字段、删除行与丢弃整组同样加锁）；直接修改预填草稿时指定草稿标识以采纳；首次编辑自动创建变更并导入旧路径未提交草稿；不触发签批预演。当待签批变更已持有对应门诊组内容时，直接调用对应的 12 个门诊旧草稿操作将返回 `409 CHANGESET_OWNS_DRAFT`。
- `clinical-changeset.adopt`（`draft · write`，仅 `human`，门诊医生与住院医生）：逐条、逐字段、逐行或按区块采纳草稿移入医生内容并加锁。按区块（section）时须传非空 draftIds 限定已核对项，审计记录采纳条目、提出者与采纳人；当所引用资料更新或新报告入账导致草稿过期时，批量采纳自动跳过过期条目，单条采纳须显式传 `confirmStale: true`（否则返回 `409 CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED`）。
- `clinical-changeset.dismiss`（`draft · write`，仅 `human`，门诊医生与住院医生）：按条目列表丢弃或按 `turnId` 一键撤销本轮全部未采纳草稿，同时在同诊次变更内留档以支持后续恢复。
- `clinical-changeset.restore`（`draft · write`，仅 `human`，门诊医生与住院医生）：按 `groupId` 与 `draftIds` 将同诊次已丢弃草稿恢复回待核对列表；原组已弃用时按不可变状态机合并入同槽位开放草稿组或新建同槽位草稿组承接。
- 新提议与同组其他建议撞号时返回 `409 CHANGESET_REV_CONFLICT`，重读后更换 `draftId`，使用最新修订号和新幂等键重试。`rowId` 与字段路径或行内容不一致时返回 `400 CHANGESET_INVALID_FIELD_PATH`，核对后重新提交。
- 采纳或编辑旧草稿时若行号冲突，医生核对后逐条丢弃，由助手重新提议。
- 逐条采纳传 `groupId` 和 `draftId`，逐条丢弃传 `groupId` 和 `draftIds`。直接编辑在组内按字段或行传 `adoptedFromDraftId`，未指定 adoptedFromDraftId 时不采纳任何建议。同号冲突 `CHANGESET_REV_CONFLICT` 时重读，按 `groupId` 分组核对，同组重号使用重读返回的新编号。修改请求后使用最新修订号和新幂等键。响应丢失时用原键查回执。找不到条目时按 `CHANGESET_DRAFT_NOT_FOUND` 刷新。
- `clinical-changeset.sign.preview`（`preview · read`，仅 `human`，门诊医生与住院医生）：签批前按运行时装配与内核级 `external-clinical-write` 窄端口能力声明判定每组执行绑定（`internal-command`、`external-write-port` 或 `structured-directive`；病历与诊断仅限 `internal-command`，结构化指令仅覆盖门诊处方、无需用药与门诊检查），在单一写事务内按步次（同 `stepNo` 下内部命令先于外部写入）以嵌套保存点静默预演内部命令组并无条件回滚（零回执、零审计、零轨迹与零业务残留），外部写端口与结构化指令组不进入写事务真实预演，仅执行静态预检与前序门禁检查；单工作区串行且超 80ms 熔断降级至静态预检；门诊仅选检查或处方而病历或主诊断未签且未一并选择时返回 `409 CHANGESET_PREREQUISITE_UNSIGNED`；预演结果连同修订号与所选组载荷摘要持久化供刷新后显示。
- `clinical-changeset.sign`（`command · high-risk-write`，仅 `human`，门诊医生与住院医生）：校验修订号与预演载荷摘要（不一致返回 `409 CHANGESET_PREVIEW_STALE`，存在 `failed` 或对账冻结组时返回 `409 CHANGESET_ATTENTION_REQUIRED`，仅因 `downstream-returned` 而待处理时不拒绝），药事与生理安全硬性拦截不可通过临床理由放行；短事务冻结步骤快照、每组不可更改的执行绑定与流程定义版本并建立语义锁（执行期间并发编辑／提出／采纳／丢弃／再签／恢复与 `care-team.transfer` 均返回 `409 CHANGESET_EXECUTING`）；按步次（不违反 `stepNo` 前提下内部命令优先于外部写入）逐组执行：内部命令组原子提交并在提交前校验栅栏（失败抛出 `409 CHANGESET_FENCING_LOST` 并整组回滚）；`external-write-port` 组携带冻结业务确定性幂等键与递增 `lease_version` 租约栅栏调用外部写端口，超时或结果不明先按原键查对端回执，仍不明则进入 `ambiguous` 对账冻结且变更转 `attention-required`（绝不自动回滚已提交组）；`structured-directive` 组生成结构化指令回执（`clinical_directive_receipt`）并即刻记为 `committed`；完诊时存在已采纳未签批内容（`no-unsigned-adopted-changeset`）或未确认录入的结构化指令（`structured-directives-acknowledged`）均返回 `409 ENCOUNTER_COMPLETION_BLOCKED`，关闭药房模块时已签批的外部处方或无需用药指令经用药结论扩展端口满足完诊用药条件；完诊通过后自动丢弃未采纳智能体草稿并关闭变更；住院开立出院医嘱时提示未签批的住院医嘱草稿，患者离院时丢弃未签批草稿并关闭变更（`discharged`）。
- `clinical-changeset.recover`（`command · high-risk-write`，仅 `human`，门诊医生与住院医生）：处理失败组或对账冻结的外部写入组。处于 `executing` 或对账冻结态的外部组不可重试、放弃、退回草稿或同事接手（返回 `409 CHANGESET_GROUP_RECONCILIATION_FROZEN`，同槽位新建草稿返回 `409 CHANGESET_ATTENTION_REQUIRED`），仅支持医生人工核实后通过 `reconcile-verdict` 登记对账结论（`confirmed-applied` → `committed` 或 `confirmed-not-applied` → `failed`）离开冻结。内部失败组支持 `retry-original-key`（仅原执行医生本人，先查原键回执，命中补记 `committed`，否则原键原载荷重放）、`return-to-draft`（仅原执行医生本人）、`discard` 与 `colleague-takeover`（若原回执已存在则自动作废接手并补记 `committed`，否则同事务 `skipped` + 新承接草稿组）；外部失败组仅支持 `retry-original-key`（严禁换键，递增 `lease_version` 租约版本栅栏，旧尝试晚到结果不匹配则忽略）或 `discard`（重开须新建一组）。全部未处理退回、失败与冻结组处理完毕后变更回到 `open`；进程异常中断残留的 `executing` 组在服务端重启恢复时，内部组转为 `failed`，外部写端口组转为 `ambiguous` + 对账冻结，变更进入 `attention-required`。
- `clinical-changeset.directive.acknowledge`（`command · high-risk-write`，仅 `human`，门诊医生）：记录门诊医生本人已将 `structured-directive` 生成的结构化临床指令录入医院系统的声明（写入 `copy_acknowledged_at` 与 `copy_acknowledged_by_actor_id`，要求幂等键与回执预期状态 `expectedStatus` 并发校验），全部结构化指令确认录入后方可解除 `structured-directives-acknowledged` 完诊阻断。

`clinical-changeset.edit` 的 `set` 和 `upsert-row` 在操作内用 `adoptedFromDraftId` 标明替换、追加或修改采纳的建议。收到 `409 CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED` 后重新读取，医生本人核对更新资料后才可用新幂等键在该操作传 `confirmStale: true`。禁止从 `stale` 自动生成确认。独立手写不采纳，省略这两个字段，同字段或同行的建议均保留，引用事实仍待核验。

草稿的 `reportedFactReferences` 为独立的自报事实引用数组，每项是 `{ factId, sourceReference, sourceVersion }`，不替代原 `sourceReferences` FHIR 引用。医生 `clinical-changeset.adopt` 或直接修改草稿的 `clinical-changeset.edit` 在同一事务核验本次实际采纳的引用，患者、主体或版本不符时整次回滚；`confirmStale` 不能越过事实版本门禁。提出、预览、丢弃和未采纳均不采信。草稿与采纳审计保留引用和医生身份，旧 JSON 仍可读；没有智能体采信工具。外院单据身份核对放行独立于事实采信，草稿采纳不放行隔离资料。

## 照护计划

`longitudinal.care-plan.list` 和 `longitudinal.care-plan.read` 允许有计划读取责任的人类或智能体查询。门诊医生列出患者计划时可同时传 `--subject-kind outpatient --subject-id <case-id>`，无就诊时用 `--subject-kind patient --subject-id <patient-id>`。只从 `candidates` 中选择 `adopted` 为真的确切方案。候选给出 `decisionId` 时必须原样使用，同一决定仅选一项。没有明确替代关系时，按独立目的保留选择，不按类别推断互斥。

助手通过 `clinical-changeset.propose` 提议一个 `longitudinal-action` 组，字段 `longitudinal.actions` 使用 `set`。值包含 `patientId` 和非空 `actions`。每项填 `kind=activate`、`packId`、`packVersion`、`bindingRevision`、稳定的 `decisionId`、完整 `protocol`、`goals` 和 `reason`。可指定 `attendingRoleId`、`nurseRoleId` 或 `unitPool`。由责任医生本人编辑、预演并按摘要签批。失权或采用版本变化时停止，重新读取。结果未知时用原键恢复，禁止助手代签。

```bash
clinmesh longitudinal care-plan list --patient-id <patient-id>
clinmesh longitudinal care-plan read --plan-id <plan-id>
```

## 在途检查结果闭环

`longitudinal.closure.list`、`longitudinal.closure.read` 为人类与智能体的只读查询，受当前执业岗位和闭环责任约束。完诊条件提示本人跟进时，已出报告仍须全部已阅。完诊后用 `pendingRequestIds` 查看待回申请，按 `reports` 的报告编号、版本及 `pendingReview` 识别待复核结果。`criticalAlerts` 为既有危急值状态，空值不表示无危急值。无权读取时核对当前岗位，不跨患者重试。

```bash
clinmesh longitudinal closure list --patient-id <patient-id>
clinmesh longitudinal closure read --closure-id <closure-id>
clinmesh longitudinal closure claim-orphan --input @claim-orphan.json --idempotency-key <key>
clinmesh longitudinal closure abnormal-followup --input @abnormal-followup.json --idempotency-key <key>
clinmesh longitudinal closure issue-external --input @issue-external.json --idempotency-key <key> --yes
clinmesh longitudinal closure return-visit --input @return-visit.json --idempotency-key <key>
```

上述四个写命令仅供人类门诊医生本人操作。输入文件直接填写业务字段，均含 `patientId`。认领另填 `receiptId`，只接受本人可访问患者的未关联当前回执。异常随访另填 `reportId`、整数 `reportVersion` 与 `priority`，已有闭环填 `closureId`，未建环的本院报告填原申请 `serviceRequestId`，二者互斥。外送签发另填在诊 `encounterId`、`placerOrderNo`、`service`、`performer` 与 `priority`，核对后确认。急件 `urgent` 两小时，高优先级 `high` 当日，常规 `routine` 无截止。回诊另填 `closureId`，须为责任医生且原门诊完诊未超过 72 业务小时。成功后使用新 `caseId`，原就诊保持锁定。

未建环申请示例 `{"patientId":"synthetic-patient","serviceRequestId":"synthetic-order","reportId":"synthetic-report","reportVersion":1,"priority":"high"}`。

传输中断先用原操作编号和原键查询命令回执，确认不存在时再用原输入和原键重放。完诊后，原责任医生仍可用原输入和原键恢复已签发的外送回执，不能补开新单。`ROLE_NOT_ALLOWED` 核对岗位和责任，`WORKFLOW_CONFLICT` 刷新闭环与回执，核对报告版本、申请单号和时限。`CONTEXT_INACTIVE` 停止旧 Epoch 操作。禁止用新键绕过拒绝。

仅当前负责的门诊医生本人可执行高风险操作 `longitudinal.closure.review`。核对详情的 `reviewTasks` 中对应版本的结论、结果及待回项目后，在 `closure-review.json` 填入 `closureId`、`patientId`、`reportId` 和整数 `reportVersion`。同一请求重用原幂等键。403 时停止并核对岗位，409 时重新读取并人工核对。医技已阅和他人复核均不能替代本人核对，此命令不放行报告。

```bash
clinmesh longitudinal closure review --input @closure-review.json --idempotency-key <key>
```

医生本人读取闭环详情，将 `closureId`、`patientId`、`revision` 和 `changeset` 中的 `changesetId`、`rev` 填入动作文件。编辑时增加非空 `actions` 数组。`release` 动作填写 `kind`、逐版 `reports`（`reportId`、`reportVersion`）、原样的 `pendingRequestIds`、`explanation`、`nextStep`、`notify` 和 `needsFollowup`。`contact`、`disposition`、`recall` 按 `releaseId` 记录告知、处置或追回及 `note`，转交须有 `acceptedBy`。`finish` 须排最后，填写 `resolution` 和所需的 `resolutionNote`。编辑后重新读取版本，预演与签批文件只含上述五个定位和版本字段。核对预演结果后由医生本人签批。每步独立幂等键，重放原请求复用原键。403 停止，409 重新读取并核对，422 先处理未结责任。

```bash
clinmesh longitudinal action edit --input @closure-edit.json --idempotency-key <key>
clinmesh longitudinal action preview --input @closure-preview.json --idempotency-key <key>
clinmesh longitudinal action apply --input @closure-apply.json --idempotency-key <key>
```

## 待签批变更命令

```bash
clinmesh clinical-changeset read --subject-kind outpatient --subject-id <outpatient-case-id>
clinmesh clinical-changeset propose --input '{"subjectKind":"outpatient","subjectId":"case-demo","expectedRev":0,"turnId":"turn-lab","proposals":[{"groupKind":"investigation-batch","investigationKind":"laboratory","entries":[{"fieldPath":"investigation.items","operation":"list-add","value":{"rowId":"r1","catalogItemId":"catalog-demo","indicationCode":"code-demo"}}]}]}' --idempotency-key <key>
clinmesh clinical-changeset propose --input @changeset-propose.json --idempotency-key <key>
clinmesh clinical-changeset edit --input @changeset-edit.json --idempotency-key <key>
clinmesh clinical-changeset adopt --input @changeset-adopt.json --idempotency-key <key>
clinmesh clinical-changeset dismiss --input @changeset-dismiss.json --idempotency-key <key>
clinmesh clinical-changeset restore --input @changeset-restore.json --idempotency-key <key>
clinmesh clinical-changeset sign preview --input @changeset-sign-preview.json
clinmesh clinical-changeset sign commit --input @changeset-sign.json --idempotency-key <key> --yes
clinmesh clinical-changeset recover --input @changeset-recover.json --idempotency-key <key> --yes
clinmesh clinical-changeset directive acknowledge --input @changeset-directive-ack.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id clinical-changeset.propose --idempotency-key <key>
clinmesh command receipt get --operation-id clinical-changeset.edit --idempotency-key <key>
clinmesh command receipt get --operation-id clinical-changeset.adopt --idempotency-key <key>
clinmesh command receipt get --operation-id clinical-changeset.dismiss --idempotency-key <key>
clinmesh command receipt get --operation-id clinical-changeset.restore --idempotency-key <key>
clinmesh command receipt get --operation-id clinical-changeset.sign --idempotency-key <key>
clinmesh command receipt get --operation-id clinical-changeset.recover --idempotency-key <key>
clinmesh command receipt get --operation-id clinical-changeset.directive.acknowledge --idempotency-key <key>
```

`changeset-propose.json` 合成示例（仅限智能体调用）：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedRev": 0,
  "turnId": "turn-synthetic-001",
  "proposals": [
    {
      "groupKind": "clinical-note",
      "entries": [
        {
          "fieldPath": "clinicalNote.presentIllness",
          "operation": "set",
          "value": "患者近三日阵发性咳嗽，偶伴低热。",
          "rationale": "依据问诊主诉与病史整理",
          "sourceReferences": [
            {
              "reference": "Encounter/synthetic-encounter-001",
              "versionId": "2"
            }
          ]
        }
      ]
    }
  ]
}
```

`changeset-edit.json` 合成示例（仅限人类医生调用）。医生手写处置意见，修改现病史建议，并已核对主诉所引用的更新资料。

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedRev": 1,
  "edits": [
    {
      "groupKind": "clinical-note",
      "groupId": "<clinical-note-group-id>",
      "action": "patch",
      "operations": [
        {
          "kind": "set",
          "fieldPath": "clinicalNote.disposition",
          "value": "建议复诊"
        },
        {
          "kind": "set",
          "fieldPath": "clinicalNote.presentIllness",
          "value": "阵发性咳嗽三日，伴低热一天。",
          "adoptedFromDraftId": "draft-hpi"
        },
        {
          "kind": "set",
          "fieldPath": "clinicalNote.chiefComplaint",
          "value": "咳嗽3天",
          "adoptedFromDraftId": "<draft-id>",
          "confirmStale": true
        }
      ]
    }
  ]
}
```

`changeset-adopt.json` 合成示例（仅限人类医生调用）：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedRev": 2,
  "scope": "entry",
  "groupId": "<clinical-note-group-id>",
  "draftId": "<draft-id>",
  "confirmStale": false
}
```

`changeset-dismiss.json` 合成示例（仅限人类医生调用）：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedRev": 2,
  "mode": "entries",
  "groupId": "<clinical-note-group-id>",
  "draftIds": ["<draft-id>"]
}
```

`changeset-restore.json` 合成示例（仅限人类医生调用）：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedRev": 3,
  "groupId": "<clinical-note-group-id>",
  "draftIds": ["<draft-id>"]
}
```

`changeset-sign-preview.json` 合成示例（仅限人类医生调用）：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedRev": 2,
  "selectedGroupIds": [
    "<clinical-note-group-id>",
    "<diagnosis-set-group-id>"
  ]
}
```

签批使用服务端预演基线：`sign preview` 保存完整资源版本集，并将它与修订号、所选组载荷一起绑定到 `payloadDigest`。`sign commit` 的 `expectedVersions` 须省略或完整回显该次预演返回的版本表。空表、缺键、增键或改值均返回 `409 CHANGESET_PREVIEW_STALE`，不能用刷新后读到的新版替换预演版本。

冻结前发现资源版本漂移会返回 `409 EXPECTED_VERSION_CONFLICT`。遇到上述任一冻结前冲突，组仍是草稿，无须退回草稿。重新读取变更并重新预演，医生核对后将新结果的 `payloadDigest` 填入 `previewDigest`，用新幂等键执行 `sign commit`。

冠脉门诊须由责任医生在工作台逐份打开最新报告全文。签署预演列出 `reportReview` 时，医生核对名称、数量和版本后才可在签署输入中加入 `"confirmReportReview": true`。取消则不提交。报告修订后重新查看、核对草稿并预演。无待复核项时省略该字段。

`changeset-sign.json` 合成示例（仅限人类医生调用，省略版本表，`previewDigest` 取自最近一次签批前预演结果）：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "expectedRev": 2,
  "selectedGroupIds": [
    "<clinical-note-group-id>",
    "<diagnosis-set-group-id>"
  ],
  "previewDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

`changeset-recover.json` 合成示例（仅限人类医生调用，用于原键重试、退回草稿、放弃失败组、同事接手或登记外部对账结论 `reconcile-verdict`）：

```json
{
  "subjectKind": "inpatient",
  "subjectId": "<admission-id>",
  "groupId": "<failed-group-id>",
  "action": "retry-original-key",
  "expectedGroupStatus": "failed"
}
```

`changeset-directive-ack.json` 合成示例（仅限人类门诊医生调用，声明已将结构化临床指令录入医院系统）：

```json
{
  "subjectKind": "outpatient",
  "subjectId": "<outpatient-case-id>",
  "directiveId": "<directive-receipt-id>",
  "expectedStatus": "pending-copy-acknowledgement"
}
```

## 第 ② 档门诊操作提议与审批（`agent-action.*`）

针对门诊医生的第 ② 档非临床事实写入操作（`encounter.consultation.ask`、`encounter.consultation.reply.retry`、`laboratory-request.retry-generation`、`examination-request.retry`、`imaging-request.retry`、`pathology-request.retry`），智能体可通过主归属 `clinmesh-shared` 的 `agent-action.propose`（需在外部 Grant 的 `--propose-operation` 清单中授权或由内置助手委派）提交带业务理由、`input` 与 `expectedVersions` 的提议（问诊与医技重试所需的 `version`、`executionTaskId`、`executionTaskVersion`、`consultation.version` 与 `replyAttempt` 均从 `doctor.case.get` 读取；参数不合法时 `INVALID_INPUT` 错误会返回具体 `issue.path`），由管理员配置的审批模式（`per-item` / `batch` / `auto`）决定是否免审批执行或进入待批列表：

- 门诊医生可通过主归属 `clinmesh-shared` 的 `agent-action.list`（例如 `clinmesh agent-action list --subject-kind outpatient --subject-id <case-id> --status pending`）查看本人访问范围内（照护团队有效授权）的待批准提议，并经 `clinmesh agent-action approve --input @action-approve.json --idempotency-key <key>` 与 `clinmesh agent-action reject --proposal-id <proposal-id> --idempotency-key <key>` 完成单条或批量确认；非本病例访问范围的医生无法查看或批准（`403 ROLE_NOT_ALLOWED`），自批返回 `403 PROPOSAL_SELF_APPROVAL_FORBIDDEN`。
- 门诊完诊（`encounter.complete`）时，服务端在同一闭环中自动将该病例尚未处理的 `pending` 提议置为 `expired`，后续批准或拒绝均返回 `409 PROPOSAL_NOT_PENDING`；在 `auto` 模式下执行 `encounter.consultation.ask` 等受理后异步操作时，事务提交与受理回执原子绑定，重启恢复按原受理回执回填且绝不重复向患者发问。

## Waiting for the patient

When the ask receipt contains `pending: true`, the question is saved and there is no patientTurn yet. Re-read the case for the current answer. While `consultation.awaitingHuman` is true, do not resend the question or run retry-reply with a new key. Original keys recover their original outcome. After a mode change, read the current consultation version and replyAttempt before deciding whether to retry.
