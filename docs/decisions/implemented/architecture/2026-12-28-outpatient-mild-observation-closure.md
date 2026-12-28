# Agent Note: 门诊轻症观察与健康咨询无用药结案路径（分档完诊门禁、观察码与快捷收口）

Status: implemented

## Problem

在现代 `Consultation` 普通门诊闭环中，[前置门诊首版结构化病历正式电子签名与主诊断确认作为开单门禁](2026-11-23-outpatient-initial-document-signing-order-gate.md)与[门诊多岗位核心诊疗生命周期、七项完诊门禁与已完诊病例时间线](../feature/2026-08-25-encounter-completion-policy.md)原先将无需用药结论（`encounter.medication-conclusion.confirm-none`）与门诊完诊（`encounter.complete`）一概绑定到 `verificationStatus = 'confirmed'` 的确诊主诊断。对于普通门诊中大量轻症自限性观察（如咳嗽 `R05`、头痛 `R51`、临床观察 `Z03.9`）或健康咨询／筛查后未见异常（`Z71.1`、`Z71.9`）且无需开药的就诊，医生既缺乏合适的观察／症状／咨询诊断目录项，又被迫把尚未确诊的观察性诊断强行点成 `confirmed` 才能记录无需用药并完诊；同时病历页缺少一键带入居家观察与红旗复诊安全网模板的快捷收口，完诊弹窗在仅缺用药结论时也无法原地确认无需用药。

## Decision

本决策部分取代[门诊首版病历签署与主诊断确认开单门禁](2026-11-23-outpatient-initial-document-signing-order-gate.md)关于无需用药结论须先确诊主诊断的约束，并扩展[门诊七项完诊门禁策略](../feature/2026-08-25-encounter-completion-policy.md)的 `primary-diagnosis-confirmed` 判定口径；所有处方签发、专病同诊复核、异常结果与零诊断红线保持原有严格边界，完整现行合同见[门诊业务流程](../../../architecture/outpatient-workflows.md)、[处方、医嘱与药事](../../../architecture/orders-and-pharmacy.md)与[临床 UI 设计合同](../../../DESIGN.md)：

1. **开单前置门禁三分档（`investigation` / `prescription` / `no-medication`）**：`OutpatientWorkflowContext.assertOutpatientOrderPrerequisites` 将原先二分的 `purpose` 细分为 `'investigation' | 'prescription' | 'no-medication'`。正式处方签发（`'prescription'`）继续严格要求已签署首版根病历与 `confirmed` 主诊断（否则返回 `409 DIAGNOSIS_UNCONFIRMED`）；四类医技申请（`'investigation'`）与无需用药结论确认（`'no-medication'`）在已签署首版根病历且满足专病同诊报告复核安全线（`requiresSameVisitReview`）后，允许任意非排除主诊断（`confirmed`、`provisional` 或 `unconfirmed`），零诊断仍以 `409 DIAGNOSIS_UNCONFIRMED` 拦截。`ClinicalChangeset` 签署预览与前端 `OutpatientOrderGateGuidance` 同步对齐该分档口径。
2. **两档完诊门禁与只读零写检查**：`EncounterCompletionPolicy` 对 `primary-diagnosis-confirmed` 实行两档判定——存在以下任一严格信号时执行严格档（主诊断必须为 `confirmed`）：（1）存在未撤回／未退回有效处方或尚未正式记录无需用药结论；（2）就诊号别要求同诊复核（`requiresSameVisitReview`）；（3）`cds.evaluateOutpatientCompletionQuality` 命中红线或警示，或存在未忽略的高危／阻断专病提示卡（`cds.hasUndismissedHighRiskBlockingPrompts`，严格零写库、零审计、零 LLM）；（4）存在未闭合检查报告、检验／功能检查结果含非正常解释或危急值（或缺少结构化结果），或存在未取消的自由文本放射影像／病理切片申请（`diagnostics.hasAbnormalOrUnclosedResults`，对缺乏结构化 `normal` 标记的自由文本报告按 fail-closed 归入严格档）。仅当正式记录无需用药结论且上述四项严格信号均不成立（包含结构化常规筛查结果全部正常且已闭合）时，进入轻症观察档，放行 `provisional`／`unconfirmed` 主诊断并输出 `已录初步/观察诊断（无用药路径可完诊）`；零诊断、`disposition` 或 `followUp` 缺失仍严格拦截。严格档信号采用惰性求值，不增加既定确诊主诊断完诊热路径的 SQL 查询数。
3. **五项轻症观察／健康咨询／症状诊断编码与幂等启动回填**：在医院基线包 `cn-renhe-general` 与离线预览种子 `preview-reference-seed` 同步补齐 `Z03.9`、`Z71.1`、`Z71.9`、`R05`、`R51` 五项 ICD-10 诊断编码，并在 `ScenarioService.ensureInitialEpoch` 与 `hospital-catalog` 模块启动的存量 Epoch 分支通过 `INSERT OR IGNORE` 幂等回填缺失编码，零 SQLite DDL 迁移且不递增存量诊断目录版本号。
4. **单轨轻症观察快捷收口与完诊弹窗原位确认无需用药**：病历页在非专病同诊复核、就诊进行中且无有效／草稿处方与未取消／草稿检查时，于处置／随访区旁提供 `按轻症观察结案`（`data-agent-responsibility`），统一通过现有 `ClinicalChangeset` 写入可编辑的居家观察与红旗复诊模板并暂存 `medication-conclusion: no-medication`，不改动 `ClinicalSignBar`；若医生已手写处置或随访，强制弹窗提供「保留现有内容 / 追加模板 / 替换为模板」，绝不静默覆盖。完诊预览新增仅用于预览态的可选字段 `canConfirmNoMedication`；当病历、非排除主诊断、处置与随访均已完备、无处方草稿、无严格档阻断且仅缺 `medication-conclusion-recorded` 时，完诊弹窗在该行旁呈现带 `data-agent-confirm` 的 `确认无需用药` 按钮，调用现有 `encounter.medication-conclusion.confirm-none` 并在刷新后保持弹窗签名基线同步。

## Alternatives considered

- **允许零诊断直接按“健康咨询”完诊，或自动代医生填入默认 `Z71.9` 诊断**：被拒绝。门诊正式归档与 FHIR `Encounter.diagnosis` 仍需医生本人明确记录本次临床印象（哪怕是观察或咨询编码），零诊断或静默自动落码会模糊临床责任边界。
- **在完诊弹窗内把“确认无需用药”与“签署并完诊”合并为单次服务端复合命令**：被拒绝。拆分 `encounter.medication-conclusion.confirm-none` 与 `encounter.complete` 保持各领域聚合的独立幂等键、审计事件与回执恢复语义，且允许医生先确认用药结论再最后核对完诊清单。
- **新增数据库迁移或独立“轻症快速结案”表／状态机**：被拒绝。通过现有 `diagnosis_catalog` 幂等回填、`ClinicalChangeset` 单轨草稿与只读两档完诊策略即可完整表达业务语义，避免引入第二套结案状态机或迁移风险。

## Consequences

- 普通门诊轻症观察、健康咨询与筛查正常未见异常病例无需伪造 `confirmed` 诊断即可记录无需用药并完成标准七项门禁完诊，同时仍强制保留结构化病历、非排除主诊断、居家处置与红旗随访安全网。
- 处方开具、专病号同诊复核、未闭合或异常／危急检查结果、CDS 完诊质控警示与未忽略高危专病提示卡全部自动落入严格档，必须升级确认主诊断后方可完诊。
- 既有 `.data/` 工作区无需重置 Epoch 或执行数据库迁移，重启后自动获得 `Z03.9`、`Z71.1`、`Z71.9`、`R05`、`R51` 五项诊断编码且不破坏历史目录版本。
