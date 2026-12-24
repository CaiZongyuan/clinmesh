# Agent Note: 匿名化 Authored 病例可见既往史引用并阻断检验草稿真值探测

Status: implemented

## Problem

在初诊前（医生与临床助手 Agent 尚未下达初步诊断前），主分支存在两处可泄露 `Case Truth`（隐藏病例真值）的隔离漏洞：

1. **可见既往史与受试者引用 ID 明文泄露病例答案**：`AuthoredCasePackCompiler`（`apps/server/src/modules/case-simulation/domain/authored-case-pack-compiler.ts`）编译可见 FHIR Bundle 时，直接将 `definition.id`、语义化 `definition.patient.id`（如 `authored-cardio-nstemi-01`、`authored-cardio-borderline-ffr-03`）及事件/条目 ID 拼入可见 `Patient` 与 `visibleHistory` 资源的 `id`、`fullUrl` 和 `subject.reference`（如 `urn:uuid:cardio-nstemi-chest-pain-v1-history-cond-htn-lipids-2025-htn`）。这些 `sourceReference` 与原始 `resource_json` 穿透至 `doctor.case.history.{search,read}`、`/api/sim/v1/synthetic-cases/:caseId/history/detail`、`clinical-fact-ledger.read`、`disease-packs.read`、`clinical-prompts.read`、`disease-pack-task-{readiness,facts}.read` 以及住院侧对应只读接口，导致 `cardio-nstemi-chest-pain-v1`、`fh-premature-cad-clue-v1`、`trap-epigastric-t2dm-ruleout-v1`、`cardio-borderline-ffr-gdmt-v1` 等病例的最终诊断或陷阱标签在初诊前明文暴露。
2. **检验草稿与开单前置校验存在真值布尔预言机**：`OutpatientLaboratoryService.#assertInvestigationGenerationSupported` 在保存非发布服务类检验草稿（`encounter.laboratory-request.draft.set`，普通 `write` 无需医生审批）及签发前置校验时调用 `InvestigationService.generationCapabilityForCase`，后者直接读取 `synthetic_case_truth.hiddenResources` 并按单项是否预置返回 `supported: true/false`（表现为 `200` vs `409 CATALOG_CONFLICT`）。临床助手可在初诊前反复试探草稿接口反推后台真值预置了哪些特定检验项目。

## Decision

1. **在编译源头生成确定性无语义 UUID 替换全部可见 `Patient` 与 `visibleHistory` 资源 ID**：
   - 在 `authored-case-pack-compiler.ts` 中引入 `opaqueVisibleHistoryId`，基于 `SHA-256('clinmesh:visible-history:v1', definition.id, resourceType, ...localIds)` 派生 RFC 4122 v5 形态的确定性匿名 UUID，统一应用于可见 `Patient` 与 `visibleHistory` 下的 `Encounter`、`Condition`、`Observation`、`MedicationRequest` 的 `id`、`fullUrl`、`subject.reference` 及子资源的 `encounter.reference`（管理侧 `source.patientId` 仍保留原 `definition.patient.id` 维持库内去重与管理溯源）。
   - 保持同一病例定义重复编译产出完全一致的匿名 UUID 与 `contentHash`，并保留编译期重复 ID 校验（`DUPLICATE_RESOURCE_ID`）与既有 `Case Truth` 隐藏索引资源 ID 的管理员可读性。
   - 同步刷新 `data/manifests/dsap-golden-baseline.json` 中由可见来源哈希变化引起的 `authoredPackHash` 与 `extraGoldenPackHash`（10 例临床评估与 4 道门禁结果零差异）。
2. **移除真值探测方法并统一为真值盲（truth-blind）前置能力校验**：
   - 从 `InvestigationService`、`CaseSimulationPort`、`DiagnosticSimulationResolverPort` 与 `DiagnosticsOutpatientHostPort` 彻底移除读取 `synthetic_case_truth.hiddenResources` 的 `generationCapabilityForCase`，替换为 `orderingCapabilityForCase`（返回不含虚假解析来源声明的 `InvestigationOrderingCapability`：`{ supported: true }` 或 `{ reason: 'agent-unavailable' | 'metadata-incomplete' | 'no-case-source', supported: false }`）。
   - `orderingCapabilityForCase` 对 `clinmesh-authored` 与 `synthea` 病例统一执行相同的真值盲校验：仅核验病例物化来源是否存在、Profile 有效以及静态 `agentLaboratoryMetadata(concept)` 元数据完整（缺失元数据统一返回 `metadata-incomplete` → `409 CATALOG_CONFLICT`；无合成源与遗留底账仍返回 `LABORATORY_GENERATION_UNSUPPORTED`）。单个检验项是否存在于 `hiddenResources` 严格延后至医生正式签发后的异步模拟阶段（`InvestigationService.resolveForRequest`）裁决。
3. **建立端到端防透题回归门禁**：在 `apps/server/tests/fixtures/case-truth-anti-leak.ts` 集中维护匿名 UUID 正则与剧透关键字断言，由 `authored-case-pack-compiler.test.ts`、`case-truth-anti-leak-http.test.ts` 与 `synthetic-case-http.test.ts` 共同覆盖全部 12 例内置 Authored / Golden / Coronary 病例、门诊与住院全部相关只读接口（含原始可见历史详情与 Agent 宏投影）以及 `clinmesh-authored` / `synthea` 检验草稿真值盲与 `metadata-incomplete` 契约；延伸自[固定来源直接住院、通用多病例 Authored Case Pack 编译器与分阶段真值解析](../architecture/2026-11-19-authored-case-pack-compiler.md)与[仿真、病例与素材](../../../architecture/simulation.md)的 `Case Truth` 隔离契约。

## Alternatives considered

- **仅在 `agent-his-tools.ts` 的 `compactHisOperationOutput` 中裁剪或掩码 `entryId`/`factId`/`recordId`**：前端医生接口（含 `/api/sim/v1/synthetic-cases/:caseId/history/detail`）、CLI 与非压缩路径仍会继续暴露明文 `definition.id` 或 `definition.patient.id`，且下游回查依赖一致的 `entryId`，无法在出口单点根治，因此放弃并下沉到编译源头匿名化。
- **保留 `Patient.id` 与 `subject.reference` 为明文 `definition.patient.id`**：尽管 `visibleSourceClinicalSchema` 会剥离 `subject`，但面向门诊医生与分诊护士开放的原始可见历史详情接口会原样返回 `resource_json` 中的 `subject.reference`，造成 `authored-cardio-nstemi-01` 等语义化受试者 ID 残留泄露，因此连同 `Patient` 与 `subject.reference` 一并匿名化。
- **保留旧 `generationCapabilityForCase` 并仅靠注释约束调用方，或对 `clinmesh-authored` 跳过 `metadata-incomplete` 校验**：前者在生产代码零调用下留下可被误用的真值探测入口，后者导致 `clinmesh-authored` 与 `synthea` 在缺元数据检验目录项上的 `409 CATALOG_CONFLICT` 合同分裂，因此直接移除 `generationCapabilityForCase` 并统一静态元数据校验。

## Consequences

- 全部通过 `AuthoredCasePackCompiler` 编译的病例在初诊前对门诊、住院只读接口、原始可见历史详情、临床事实账本、专病包、提示卡与 Agent 宏投影均保持无语义匿名引用，彻底消除病例 `definition.id`、`definition.patient.id` 或诊断/陷阱标签泄露。
- 医生与 Agent 均无法通过反复保存/删除非发布类检验草稿探测 `synthetic_case_truth.hiddenResources` 中的预置检验集合；元数据不完整项在 `clinmesh-authored` 与 `synthea` 上一致返回 `409 CATALOG_CONFLICT`，正式签发未预置检验后仍由 `InvestigationService.resolveForRequest` 一致产出 `generation-failed`（`INVESTIGATION_UNSUPPORTED`）。
- 既有 `data/manifests/dsap-golden-baseline.json` 中的 `authoredPackHash` 与 `extraGoldenPackHash` 随编译哈希更新；本变更不改动基于可见外院事实的合法 CDS 规则匹配逻辑。
