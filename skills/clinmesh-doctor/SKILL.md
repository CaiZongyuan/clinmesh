---
name: clinmesh-doctor
description: ClinMesh outpatient doctor CLI workflows for consultation, diagnosis, Hospital Services, laboratory, imaging and pixel-free functional examination requests, medication conclusions, structured clinical documents, automatic recording controls and patient/doctor/report source attribution, report acknowledgement, correction navigation, and Encounter completion.
---

# ClinMesh Doctor

Read [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md) first. Read [references/clinical-workflows.md](references/clinical-workflows.md) before the first write in a case and before preparing a signature.

Start from the queue and current case DTO; it owns the responsible doctor, current versions, frozen dialogue turns and visible evidence. On an `awaiting-doctor` Synthetic Case, the first consultation question also starts the first visit and binds this Practitioner Role as responsible doctor. Follow the standard outpatient workflow order (`consultation -> record -> diagnosis -> laboratory -> prescription`): complete consultation history collection, sign the initial structured clinical document (`encounter.clinical-document.sign`), and confirm a primary diagnosis (`encounter.diagnosis.confirm`) before formally issuing any outpatient investigation (`encounter.{laboratory,examination,imaging,pathology}-request.issue`), prescription (`encounter.prescription.issue`), or no-medication conclusion (`encounter.medication-conclusion.confirm-none`); early issuance returns `CLINICAL_DOCUMENT_UNSIGNED` or `DIAGNOSIS_UNCONFIRMED` (HTTP 409) while keeping draft saves and read-only order-set/quality preflight unblocked. Re-read the case after every write because independent lifecycles may advance different resources.

Use `registrationNumber` from the queue or case DTO to identify this visit. A `null` value means the legacy visit number was not recorded; report it as missing. `patient.identifier` identifies the patient and cannot replace the visit number. Preserve the full number when reading, displaying, copying or searching it, including historical formats.

```bash
clinmesh doctor queue list
clinmesh doctor queue list --view waiting
clinmesh doctor queue list --view active
clinmesh doctor case get --case-id <case-id>
clinmesh doctor case history search --case-id <case-id> --source local-completed --page 1 --page-size 10
clinmesh doctor case history read --case-id <case-id> --source local-completed --entry-id <entry-id>
clinmesh encounter consultation ask --input @question.json --idempotency-key <key>
clinmesh encounter consultation retry-reply --input @reply-retry.json --idempotency-key <retry-intent-key>
```

Read `consultation.replyAttempt` and the original Command receipt after an interrupted response. An `executing` attempt keeps its original deadline and model, including when another retry key joins it. The same ask/retry key replays its saved reply or terminal `failed`/`unknown` outcome without new inference. Missing or outdated persona bindings retain `CONSULTATION_CASE_NOT_FOUND` (404) or `CONSULTATION_PERSONA_OUTDATED` (409), respectively, including on replay; restore a valid persona binding before an explicit new retry. Only an explicit clinician retry after termination uses a new retry intent key; follow the [consultation recovery reference](references/clinical-workflows.md#consultation-and-diagnosis) before recovering an unanswered turn.

`MODEL_CONTROL_BLOCKED` (409) preserves the saved doctor question. Read the case and original receipt: a `blocked` reply can resume when model controls recover, using the original model and deadline while its authorization and case remain valid. After termination, an explicit clinician retry uses a new retry intent key. An `unknown` request requires that explicit decision and never resumes merely because controls recover.

`--view waiting` selects cases awaiting first visit or revisit. `--view active` selects first visits, revisit drafts, and cases awaiting reports. Omit `--view` to list both groups. Filtering precedes pagination and the returned total belongs to the selected group. Completed Encounters use `doctor completed-cases list`.

队列和病例详情中的 `presentation: null` 表示没有分诊来源的临床表现，不能推断无症状或生命体征正常。保留病例并读取已有病历、问诊记录等可见证据；不得从 Case Truth 补造主诉、体征或分诊记录。缺失时结构化病历的主诉、现病史和体格检查初始为空，已有持久草稿不受影响。


`reference.diagnoses.search`、`reference.laboratory.search` version 2 与 `reference.medications.search` version 4 允许受信 `inpatient-doctor` 检索同一已安装的诊断、检验及具体药品 Reference Catalog，其中 `reference.medications.search` 支持单字关键词检索并按剂型与通用名确定性返回 `defaultRouteCode` 与 `allowedRouteCodes`。住院可用性和缺项通过 `inpatient catalog-search` 查询，Reference 身份不直接用于开立。住院诊断确认和医嘱执行遵循 [clinmesh-inpatient](../clinmesh-inpatient/SKILL.md)，不复用门诊病例与支付门禁。

```bash
clinmesh reference diagnoses search --query 高血压 --page 1 --page-size 20
clinmesh reference medications search --query 阿司匹林 --page 1 --page-size 20
clinmesh reference laboratory search --query 血红蛋白 --page 1 --page-size 20
```


同患者出院后可从挂号入口建立独立门诊问诊。病例历史使用上面的 case-scoped 命令；先检索，再用返回的 entryId 读取详情。local-completed 包含当前医生经治的完诊门诊和当前患者的已出院住院摘要；record.kind 为 inpatient 时保留住院日期、正式诊断、已完成手术和报告，以及药物医嘱的剂量、给药途径（`routeCode`）、频次与状态，不当作本次处方。visible-source 只返回物化可见病史，缺失表示未记录；完诊病例库仍只含门诊。

## Clinical conclusions

Diagnosis and medication conclusions are independent. Save a controlled diagnosis draft and confirm it only when exactly one entry is primary. When a diagnosis is already confirmed, saving and confirming a new draft creates a new revision; re-read the case before downstream medication or completion decisions. In modern Consultation visits, both `encounter.prescription.issue` and `encounter.medication-conclusion.confirm-none` require an already signed initial structured clinical document (`CLINICAL_DOCUMENT_UNSIGNED`) and a confirmed primary diagnosis (`DIAGNOSIS_UNCONFIRMED`); once satisfied, later diagnosis or clinical document revision drafts do not revoke ordering eligibility. Then either issue a valid prescription or explicitly confirm no medication. Keep every outpatient prescription single-source: choose outpatient hospital pharmacy items from `catalog clinical get` (billed and dispensed in-hospital, exposing `defaultRouteCode`, `allowedRouteCodes`, and optional read-only synthetic `packageInsert` summaries with `disclaimer: "合成教学参考，非真实上市产品法定说明书"` that never enter issued snapshots) or national reference products from `reference medications search` (external electronic prescription with derived `defaultRouteCode` and `allowedRouteCodes`: satisfies Encounter completion and supports withdrawal without creating hospital charges or pharmacy tasks); mixing both sources returns `CATALOG_CONFLICT` with `reason: PRESCRIPTION_MIXED_CATALOG_SOURCES`. Every prescription draft and issued item requires a controlled `routeCode` (`PO | IVGTT | IV | IM | IH | SL | TOP | INH`) within the item's `allowedRouteCodes` and accepts optional `instructions` (e.g. PRN nitroglycerin sublingual repeat limits from `order-set-drafts` `instructionsZh`). Inspect error `code` (`CLINICAL_DOCUMENT_UNSIGNED`, `DIAGNOSIS_UNCONFIRMED`) or `reason` on prescription rejection and recover at the blocking step (`PRESCRIPTION_DIAGNOSIS_UNCONFIRMED`, `PRESCRIPTION_COMBINATION_NOT_ALLOWED`, `PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED`, `PRESCRIPTION_ALLERGY_CONFLICT`, `PRESCRIPTION_DOSAGE_NOT_ALLOWED`, `PRESCRIPTION_ROUTE_NOT_ALLOWED`, `PRESCRIPTION_ALREADY_ISSUED`, `PRESCRIPTION_NO_MEDICATION_RECORDED`, `PRESCRIPTION_DRAFT_STALE`, `PRESCRIPTION_ENCOUNTER_NOT_ACTIVE`); see [medication workflow reference](references/clinical-workflows.md#medication). A signed, undispensed prescription may be withdrawn through its own command. Active insurance allocations block withdrawal with `WORKFLOW_CONFLICT`, including zero fund and personal-account benefits that still affect annual deductible accrual. Have the cashier cancel the original insurance settlement through `clinmesh insurance cancel` in the billing skill, then reread current prescription and MedicationRequest versions before withdrawal.

```bash
clinmesh encounter diagnosis draft set --input @diagnosis.json --idempotency-key <key>
clinmesh encounter diagnosis draft set --input @diagnosis-discard.json --idempotency-key <key>
clinmesh encounter diagnosis confirm --input @diagnosis-confirm.json --idempotency-key <key>
clinmesh encounter prescription draft set --input @prescription.json --idempotency-key <key>
clinmesh encounter clinical-quality get --encounter-id <encounter-id> --gate outpatient-prescription
clinmesh encounter prescription issue --input @prescription-issue.json --idempotency-key <key>
clinmesh encounter medication-conclusion confirm-none --input @no-medication.json --idempotency-key <key>
clinmesh prescription withdraw --input @withdrawal.json --idempotency-key <key>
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

独立门诊检验、放射、病理和功能检查申请在保存草稿后，正式签发前必须已完成首版结构化病历正式电子签名（否则以 `CLINICAL_DOCUMENT_UNSIGNED` 拒绝）并已确认至少一条主诊断（否则以 `DIAGNOSIS_UNCONFIRMED` 拒绝），同时审阅当前服务的 `outpatientBilling` 价格、币种、单位、来源和版本；缺价仍可保存草稿，正式开立以 `CATALOG_CONFLICT` 拒绝并保留草稿，刷新目录后重新审阅。医生页面清单的 `reviewedService` 保留已审阅服务与价格，变更后须显式重新审阅；该确认接口没有 CLI 或 Agent Grant。开立产生原申请的唯一费用，足额确定资金后才放行。取消、重试和历史免费申请按[独立检查收费与取消步骤](references/clinical-workflows.md#outpatient-investigation-billing-and-cancellation)处理。

Laboratory draft, issue, cancellation, generation retry and report acknowledgement are separate states. Search the current case laboratory catalog before saving a draft; every returned item is an active, doctor-orderable Hospital Laboratory Service carrying its `specimen` and optional structured `specimenContainer` (tube cap color, container name, specimen category, collection requirement, and `mergeable` flag), and all 15 `laboratory-cn` panels and atomic tests ship with positive default synthetic outpatient prices. Use its Hospital Service ID and current versioned report definition. Quantitative result definitions expose optional `criticalMinimum` and `criticalMaximum` bounds, and quantitative report results (including `doctor completed-cases get`) expose an optional boolean `critical` flag separate from `interpretation`. A global Reference Concept is terminology, not an orderable service, and cannot be submitted as the catalog item. Only acknowledge a signed current report. Report correction requires an administrator Grant, recomputes `interpretation` and `critical` against the frozen definition, and creates a new immutable report chain. Other Hospital Service order and completion operations use their current ServiceRequest versions.

保存草稿或签发返回 `LABORATORY_GENERATION_UNSUPPORTED` 时，该病例缺少所选检验的结果底账，不要重复提交同一开单。已有申请的 `generationError.code` 为 `INVESTIGATION_TRUTH_INCOMPATIBLE` 时，精确病例真值与冻结报告定义不兼容；该错误与 `INVESTIGATION_UNSUPPORTED` 均不能重试，可按当前申请版本取消。`INVESTIGATION_OUTPUT_INVALID`、`AI_TIMEOUT` 和 `AI_REQUEST_FAILED` 仍可按当前版本重试生成，也可取消。旧 `INVESTIGATION_OUTPUT_INVALID` 单位冲突申请可以重试，由当前解析规则换算或重新分类；申请继续使用原冻结服务。取消只适用于 `issued` 或 `generation-failed`，仍须使用当前版本与新的幂等键。

模型控制拒绝时保留有效检验待办，控制恢复后接续。`MODEL_OUTCOME_UNKNOWN` 表示派发结果未知，停止自动重发；医生明确决定后才使用 `laboratory-request retry-generation`，不通过重复开单恢复。

```bash
clinmesh doctor case laboratory-catalog search --case-id <case-id> --query <term>
clinmesh catalog clinical get
clinmesh encounter laboratory-request draft set --input @laboratory.json --idempotency-key <key>
clinmesh encounter laboratory-request issue --input @laboratory-issue.json --idempotency-key <key>
clinmesh laboratory-request cancel --input @laboratory-cancel.json --idempotency-key <key>
clinmesh laboratory-request retry-generation --input @laboratory-retry.json --idempotency-key <key>
clinmesh laboratory-report acknowledge --input @report-acknowledgement.json --idempotency-key <key>
clinmesh laboratory-report correct --input @report-correction.json --idempotency-key <key>
clinmesh service order --input @service-order.json --idempotency-key <key>
clinmesh service complete --input @service-completion.json --idempotency-key <key>
```

## Functional examination requests

ECG（12 导联心电图）与 TTE（经胸超声心动图）使用 examination 独立申请，不依赖影像或病理素材。先查当前病例服务目录，保存服务与指征草稿，再用其当前版本签发；收费员按原费用收款或办理医保，足额确定资金后才执行。报告中的 findings、impression 与 results 是可读的冻结结果，不提供波形、像素或任意报告正文写入。

作者定义病例必须提供完整精确真值；普通 Synthea 成人病例缺少完整精确真值且存在心血管阳性事实时，申请进入 generation-failed，不会补造正常报告；INVESTIGATION_TRUTH_INCOMPATIBLE 与 INVESTIGATION_UNSUPPORTED 先保留原失败事实并重新评估检查需求，不通过重复开单绕过。其他可恢复执行故障按当前 Task 与申请版本重试原申请，保留原费用与结果快照。已签发报告用 examination-report acknowledge 确认已阅；该确认只表示阅读文字和结构化结果，完诊前必须处理所有未完成申请与未阅报告。取消与资金冲突按[共享收费与取消步骤](references/clinical-workflows.md#outpatient-investigation-billing-and-cancellation)处理。

```bash
clinmesh doctor case examination-services list --case-id <case-id>
clinmesh encounter examination-request draft set --input @examination-draft.json --idempotency-key <key>
clinmesh encounter examination-request draft delete --input @examination-draft-delete.json --idempotency-key <key>
clinmesh encounter examination-request issue --input @examination-issue.json --idempotency-key <key>
clinmesh examination-request cancel --input @examination-cancel.json --idempotency-key <key>
clinmesh examination-request retry --input @examination-retry.json --idempotency-key <key>
clinmesh examination-report acknowledge --input @examination-acknowledgement.json --idempotency-key <key>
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

`examination-acknowledgement.json`（从当前申请读取报告与版本）：

```json
{
  "requestId": "synthetic-examination",
  "expectedRequestVersion": 4,
  "diagnosticReportId": "synthetic-report",
  "diagnosticReportVersion": "1"
}
```

## Imaging requests

放射申请（胸片、胸部 CT 平扫）与检验申请共用同一套状态，但使用各自的草稿和操作；检验操作不能作用于放射申请。先读取当前病例的放射服务目录：`available: false` 表示本院当前未开展该检查，与病例病情无关，签发会以 `CATALOG_CONFLICT` 拒绝。草稿只包含服务和检查指征；正式开立冻结门诊价目并生成原费用，由收费员收款，足额确定资金后系统受理原申请。

申请状态为 `generation-failed` 时本次检查没有取得结果，不会有报告：`IMAGING_RESULT_UNAVAILABLE` 表示该病例没有可用影像，`IMAGING_RESULT_FAILED` 表示系统连续执行失败；两者都可按当前申请版本重试或取消，重试不会改变已固定的影像。报告包含检查技术、所见、印象和本院检查标识，CLI 不提供影像像素；需要阅片时在医生工作台打开影像。确认已阅返回 `IMAGING_STUDY_UNAVAILABLE` 时影像暂不可读，报告仍可读取，待影像恢复后再确认。CLI 的确认已阅表示医生已阅读报告，不代表影像曾在人面前显示；需要阅片时由医生在工作台打开影像。报告更正需要管理员 Grant，只能选择同一检查另一份已核对的报告内容，更正后当前报告需要重新确认。

```bash
clinmesh doctor case imaging-services list --case-id <case-id>
clinmesh encounter imaging-request draft set --input @imaging.json --idempotency-key <key>
clinmesh encounter imaging-request draft delete --input @imaging-draft-delete.json --idempotency-key <key>
clinmesh encounter imaging-request issue --input @imaging-issue.json --idempotency-key <key>
clinmesh imaging-request cancel --input @imaging-cancel.json --idempotency-key <key>
clinmesh imaging-request retry --input @imaging-retry.json --idempotency-key <key>
clinmesh imaging-report acknowledge --input @imaging-acknowledgement.json --idempotency-key <key>
clinmesh imaging-report correct --input @imaging-correction.json --idempotency-key <key>
```

## Pathology consultation requests

乳腺切片病理会诊面向既往做过乳腺手术的患者：患者携带既往手术的 H&E 切片，由本院病理科出具会诊报告。它与检验、放射申请共用同一套状态，但使用各自的草稿和操作；检验和放射操作不能作用于病理申请。先读取当前病例的会诊服务目录：`available: false` 表示本院当前未开展，与病例病情无关；`sourceProcedures` 是该病例可见既往病史中可以送检的手术。草稿包含服务、`sourceProcedureReference`（取自 `sourceProcedures` 的 `sourceReference`）和会诊目的；所选手术不在清单内时以 `PATHOLOGY_SOURCE_PROCEDURE_UNAVAILABLE` 拒绝。同一服务同时只能有一条进行中的会诊。

申请受理表示已收片，开始表示阅片中。状态为 `generation-failed` 时本次会诊没有取得结果，不会有报告：`PATHOLOGY_RESULT_UNAVAILABLE` 表示该病例没有可用切片，`PATHOLOGY_RESULT_FAILED` 表示系统连续执行失败；两者都可按当前申请版本重试或取消。报告包含标本信息（所选既往手术、切片数量、染色）、镜下所见、病理诊断、既有免疫组化结果和备注，CLI 不提供切片像素；需要阅片时由医生在工作台打开切片。确认已阅返回 `IMAGING_STUDY_UNAVAILABLE` 时切片暂不可读，报告仍可读取。CLI 的确认已阅表示医生已阅读报告，不代表切片曾在人面前显示。报告更正需要管理员 Grant，只能选择同一切片另一份已核对的报告内容，更正后当前报告需要重新确认。

```bash
clinmesh doctor case pathology-services list --case-id <case-id>
clinmesh encounter pathology-request draft set --input @pathology.json --idempotency-key <key>
clinmesh encounter pathology-request draft delete --input @pathology-draft-delete.json --idempotency-key <key>
clinmesh encounter pathology-request issue --input @pathology-issue.json --idempotency-key <key>
clinmesh pathology-request cancel --input @pathology-cancel.json --idempotency-key <key>
clinmesh pathology-request retry --input @pathology-retry.json --idempotency-key <key>
clinmesh pathology-report acknowledge --input @pathology-acknowledgement.json --idempotency-key <key>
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

`familyHistory`（家族史）与 `allergyHistory`（过敏史）各最多 4,000 字，可缺失或留空，表示未记录，签署不要求补齐。读取旧草稿或文书时保留缺失状态；不得自动填“无”。新患者自述直接记录到这两个字段，旧条目保留持久 field。过敏史文本不创建正式 AllergyIntolerance，也不替代正式用药过敏校验。保存和修订完整文书时保留当前两字段；清空使用空字符串。

Use independent lifecycle Commands. A document preview binds the current draft and versions; sign from that preview, and revise a signed document by creating a new revision. While the Encounter remains `in-progress` after initial signing, `encounter.clinical-document.draft.set` (version 7) saves post-sign revision drafts (such as auxiliary examination summaries or updated assessment/disposition/follow-up) without revoking initial signing eligibility; any uncommitted field difference relative to the latest signed Composition blocks `encounter.complete` under `no-pending-drafts` until committed via `clinical-document.revise` (version 4) or reverted to the latest signed content. Document signing never completes the Encounter. Read the completion preview, resolve every blocking condition, then submit Encounter Completion with the current Encounter version. Do not use combined revisit, combined signing/completion or old laboratory-order entrypoints.

Draft saves accept empty fields while collecting history; keep required keys and read the current draft version before saving. Preserve field text exactly, including whitespace and punctuation. An identical save advances the draft version while retaining recommendations for unchanged clinical input. Patient, doctor and report facts passing deterministic source checks are recorded directly into all twelve document fields, including independent menstrual, obstetric, family and allergy history. Physical examination, assessment, disposition and follow-up require explicit doctor sources; do not infer clinical decisions. There is no suggestion application, history review or undo operation. Read the current draft and consultationRecording after background progress. Entries retain ownership, currentText and ordered facts with exact patient/doctor/report sources; legacy entries use sourceTurnId and quote. Use the returned sources to trace saved evidence in the background; there is no source viewer or doctor acknowledgement step. Summaries preserve uncertainty and home/external attribution. Automatic updates replace only valid automatic ranges; manual text remains and supported corrections or contradictions are recorded separately with attribution and uncertainty. Use the normal versioned draft save for explicit text edits and preserve current fields and unsaved input.

`consultationRecording.hasSavedDraft` records whether an explicit draft save has occurred; before that save, empty fields untouched by automatic additions can still have visible triage/history prefill. Read and preserve that visible content before submitting a complete draft; after an explicit save, saved empty values are intentional.

Recording controls use `encounter.consultation-recording.control` with the current `consultationRecording.version` and Encounter version. New cases default to enabled recording when the model bridge is available. Use `activate` for an editable unsigned case with no historical sources and no recording state, passing `expectedRecordingVersion: 0`; reading the case does not activate or backfill it. An already enabled case may return `requiresContextBinding: true` after upgrade; use `activate` with its current recording version to restore the trusted doctor binding. This preserves the original version, pause, failures and source eligibility; reread after the receipt. Use pause to keep the draft stable while legal sources continue saving; resume processes unfinished patient, doctor and report sources in bounded batches; failed sources remain observable while later sources continue. A historical case reports backfill and remains unchanged until the clinician explicitly starts it. Backfill requires an existing Consultation; an Encounter without one returns `WORKFLOW_CONFLICT`. Retry actual recording failures while preserving completed sources and manual fragment ownership. Retired semantic checks have no retry action; review source meaning through current document quality control. Read `processedCount`, `remainingCount` and `failedCount` after refresh or reconnect instead of inferring progress from a model response. On a conflict, reread before choosing a new control intent; on an ambiguous write, recover its receipt using the original key.

`consultationRecording.failures` associates safe failure codes with `sourceTurnId` and retains `retrying` for interrupted server shutdown recovery. Ordinary failures do not automatically repeat whole recording attempts. `AI_TIMEOUT` or `AI_RESPONSE_INVALID` settles as failed and can be retried with the recording control; the saved original source remains available. Read that source and have the clinician complete or review the record. `AI_AUTH_FAILED` requires checking the selected model's access in settings. A patient-reply retry regenerates dialogue and does not retry history recording.

Model controls retain valid unfinished recording sources for automatic continuation and reuse completed stages. `MODEL_OUTCOME_UNKNOWN` stops automatic resending; read the saved source and retry recording only after an explicit clinician decision. Restoring controls alone does not retry this outcome.

A valid cancel-only Agent Grant can cancel a signing preparation and recover its unfinished recording. Recovery remains bound to that exact Grant; revocation, expiry or client disablement stops background recording. Follow the [clinical workflow reference](references/clinical-workflows.md#clinical-document-and-completion) for preparation, cancellation and receipt recovery.

Read `qualityControl` for document completeness, known omissions, inconsistent facts and Agent facts without supported sources. Each issue identifies its field, original evidence and a project or official rule; `needs-completion` and `needs-verification` are review categories, not clinical risk grades. Different-time facts are not automatically contradictory. Empty issues do not certify clinical safety or regulatory compliance; inspect `status`, `stale`, `notices`, `errorCode` and optional `failure.stage` / `failure.reason` before describing coverage. Failure reasons distinguish JSON, shape, source, scope, verification coverage and service errors through safe categories; a scope notice is not the cause of failure.

`doctor document-quality check` checks the saved document, or an unsaved candidate supplied together with `clientId` and `clientRevision`; it does not save the clinical draft. Poll `doctor document-quality get` using the same `clientId` for a candidate, and compare its identity and input fingerprint before using the result. The recording control version is not a quality input version. After an explicit clinician decision to retain an issue, use `doctor document-quality retain` with its current `issueId` and `expectedInputFingerprint`; `reason` is optional. The decision applies only to the related unchanged text and evidence, remains audited, and is not a new patient fact. On a version conflict, reread rather than suppressing the warning.

Identical complete clinical input shares a persistent task across saved and candidate views while each view retains its version binding. Reuse successful, pending and failed results after navigation; changing a draft version alone does not justify another model check. Retry a failed input with `refresh: true` only after the clinician explicitly requests another check. New clinical text, relevant sources, Agent authorship or authorization requires a current check; changing client identity is not a retry mechanism.

Keep Agent draft authorship through `agentGenerated: true` when setting a document; optional `agentFacts` identify the field, exact text and saved source quotes for server verification. A client citation does not prove a clinical fact, and unavailable sources remain visible for verification. The preview's `qualityControl` summarizes outstanding issues and any pending, stale or failed check; it does not add a signing gate. Existing required fields, source snapshots, version checks and final clinician confirmation still apply. Quality evidence and explicit retention belong to quality issues; automatic recording does not regain per-fragment review or source controls.

```bash
clinmesh encounter clinical-document draft set --input @document.json --idempotency-key <key>
clinmesh encounter consultation-recording control --input @recording-control.json --idempotency-key <control-intent-key>
clinmesh doctor document-quality get --case-id <case-id>
clinmesh doctor document-quality check --input @document-quality-check.json --idempotency-key <check-intent-key>
clinmesh doctor document-quality retain --input @document-quality-retain.json --idempotency-key <retain-intent-key>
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

`consultationRecording.sourceResults` reports each settled source as `recorded`, `no-new-facts`, `needs-verification` or `failed`; `needs-verification` means a recording candidate failed programmatic validation, not a separate model check. Source meaning, preservation of previous facts, correction/conflict relations and rejected facts returning without new support are checked by existing `qualityControl`. Its generation and independent review keep their normal triggers and input reuse. Legacy `consultationRecording.verification` counts are zero and `issues` empty; they do not certify semantic correctness or permit retrying retired checks. Retry only actual recording failures. Review quality status, notices and issues before describing coverage; missing context or a failed check is not a pass. Existing signing completeness, permissions, snapshots and version checks still apply without per-fragment acknowledgement.

负责门诊医生可按 [住院工作流](../clinmesh-inpatient/SKILL.md)开住院证，交登记员转收。

## Clinical risk assessment, deterministic clinical scores, guideline topics, and order set templates

门诊医生可按当前 `Encounter` 版本与 `expectedRevision` 显式录入受审计 `Clinical Risk Assessment`（`killipClass`、`cardiacArrestOnAdmission`、`anginaEpisodes24h`、`stSegmentDeviation`、`aspirinUsedLast7Days`、`smokingStatus`、`familyHistoryPrematureCad`、`knownCoronaryStenosisGe50`、`priorBleedingHistory`）；未传字段保留既有值或未记录语义，不推断默认阴性。通用床旁问答清单可通过 `doctor case bedside-questionnaire get` 按当前已激活专病包动态聚合并去重（未询问项目呈现 `没问到` / `not-asked`），门诊返回的 `packMissing` 恒为空（床旁缺项只在住院提示），通过 `doctor case bedside-questionnaire record` 按版本录入答案并保持与 9 项专病风险评估双向同步。`catalog concept-vocabulary get` 支持按 `--as-of`（`YYYY-MM-DD` 或带时区偏移 ISO 时间戳）、`--hospital-id`、`--pack-id` 与 `--query` 读取三层受控概念词表及 `approved + exact` 资格认定与检索同义词扩展（仅临床与护理/病案岗位只读访问，其余返回 `ROLE_NOT_ALLOWED`）。仅当前病例责任医生可调用 `doctor case clinical-scores get`、`doctor case guideline-topics get`、`doctor case order-set-drafts get`、`doctor case disease-packs knowledge` 与 `encounter clinical-quality get`（非责任医生返回 `ROLE_NOT_ALLOWED`），且上述临床读接口返回所属专病包来源元数据（可选 `packId`、`packVersion`、`sourcePacks`）：`doctor case disease-packs knowledge` 支持 `--as-of <YYYY-MM-DDTHH:mm:ss+08:00>`（带时区偏移完整时间戳，无对应时点快照返回 `404 KNOWLEDGE_SNAPSHOT_NOT_FOUND`）、`--include-retired` 与 `--recheck-latest`，处于 `auto-verified` 状态的专题/主张显式标为 `试用版` 并强制附带 `未经医生检查，仅用于仿真` 免责声明，原文锚点失配或来源撤回立即停用；`clinical-scores get` 从当前就诊已落库客观记录计算六项确定性算子（`ckd-epi-2021-egfr`、`cockcroft-gault-crcl`、`grace-acs`、`timi-ua-nstemi`、`precise-dapt`、`ascvd-ldl-target`），缺项返回 `status: 'incomplete'` 与具体 `missingInputs`；`guideline-topics get` 同步读取已注册 `Guideline Topic`（`acute-chest-pain-acs`、`coronary-revascularization-indication`、`pci-stent`、`contrast-kidney-hydration`、`cad-dapt-and-secondary-prevention`、`t2dm-renal-medication`）经 SHA-256、物理页码与片段完整性核验的原文段落、限定语及当前患者客观指标与缺项，不发起模型请求，来源缺失、撤回、页码片段残缺、人群隔离或超出 48 KiB 预算时返回 `status: 'unavailable'` 与原因；`catalog order-set-templates list`（operation v3）查询共享版本指纹的六套 `Order Set Template`（`chest-pain-stat-workup`、`cad-admission-baseline`、`cin-perioperative-hydration`、`cad-pci-secondary-prevention`，以及住院专用的 `pci-postop-standard`、`general-surgery-postop-standard`），`doctor case order-set-drafts get` 按患者有效确认药物过敏、`ckd-epi-2021-egfr` 与分诊结构化体征预筛门诊适用组套（传入仅限住院的模板返回 `WORKFLOW_CONFLICT` 与 `reason: ORDER_SET_SCOPE_NOT_APPLICABLE`），缺少体征或肾功输入时标为 `needs-review`（`pending-verification`）而不按正常值处理，调用本身零正式副作用，返回的 `ready`／经核实的候选沿既有检验、功能检查和处方草稿与签发命令完成开立。

```bash
clinmesh catalog order-set-templates list --scope outpatient
clinmesh catalog disease-packs list
clinmesh catalog concept-vocabulary get --as-of 2026-08-24
clinmesh doctor case bedside-questionnaire get --case-id <case-id>
clinmesh doctor case bedside-questionnaire record --input @bedside-questionnaire.json --idempotency-key <key>
clinmesh doctor case clinical-scores get --case-id <case-id>
clinmesh doctor case clinical-fact-ledger get --case-id <case-id> --as-of 2026-08-24T10:00:00+08:00
clinmesh doctor case clinical-fact-verification record --input @fact-verification.json --idempotency-key <key>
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

`clinical-prompts dismiss` 支持可选字段 `ruleOutItemId`，按单条排雷清单项忽略并保持父提示卡处于 `active` 状态（需在 `GET .../clinical-prompts?includeDismissed=true` 下查看已忽略项详情）；`clinical-prompts get` 返回的 `ruleOutItems` 携带可选声明/条件提示 `noteZh` 及最近一次部分或已完成结果摘要 `latestResult`（含数值、正常/异常与时间）。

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
