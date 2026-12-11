# Agent Note: 专病包声明新节与跨模块只读声明端口

Status: implemented

## Problem

在 W5-1a 建立专病包 v2 制品格式与单一注册服务（[专病包制品格式 v2、安全归档读取与单一加载器](../../proposed/architecture/2026-12-09-disease-pack-v2-artifact-and-single-loader.md)）之后，后续随访计划、诊前追问、门诊摘要积木、选包判定与多包槽位仲裁都需要从专病包读取结构化声明，并且不能直接访问 `DiseasePackRegistry` 内部可变状态或在热路径引入数据库写入与模型调用。同时，在 v2 格式内扩展清单元数据与四个新数据节时，必须守住三项硬约束：第一，未改动的旧 v2 制品在升级后内容哈希（`contentHash`）与既有审批恢复不能发生漂移；第二，新增的诊前问句、随访异常分级规则与安全声明必须由严格 schema 守住临床中性、采集输入闭环与逐字引文锚点边界；第三，跨模块端口注册必须保持编译期与启动期强校验，避免静默空回退掩盖装配缺陷。

## Decision

候选召回部分由[候选索引与不可变判定快照](2026-12-11-disease-pack-candidate-index.md)扩展为倒排索引与独立精评结果；本记录的声明新节、制品身份与主诉词表边界继续有效。

1. **v2 清单新增字段保持原样可选，读写分离归一化**：在 `packages/contracts/src/disease-pack.ts` 中，`diseasePackManifestSchema` 将 `applicability`（适用科室、专病门诊号别、自动生效依据）、`relations`（`more-specific-than` / `composed-of`，禁自指与重复）与 `exclusiveSlots`（`stages-and-pathway` / `order-sets` / `primary-follow-up-protocol`）声明为可选字段，严禁在制品解析与签名载荷计算期间为未声明这些字段的历史 v2 制品补入默认值，确保字节未变的旧 v2 制品保留完全一致的 `contentHash` 与持久化审批恢复行为；同时在 `computeLegacyV1DiseasePackFingerprint` 中，只要包声明了任意新增清单字段或四个新数据节，即返回 `null`，避免仅改适用条件等新字段的包误复用历史 v1 指纹。对外只读视图由 `diseasePackDeclarationManifestSchema` 归一化为空默认值。
2. **四类严格 `.strict()` 声明新节与跨节不变量校验**：在 `packages/contracts/src/disease-pack-declarations.ts` 中定义并注册四类新数据节：
   - `data/pre-visit-questions.json`：强制每个问题包含两个独立且文案语义一致的 `unknown` 快捷选项（`cannot-recall` 含“记不清”、`not-tested` 含“没查过”，禁止单选项合并、重复或挂在 `present`/`absent` 上）；防病名泄露校验合并本包标题、识别卡病名与本包自身 `diagnosis` 领域词表节点（展示名与同义词），明确排除症状类词表节点。
   - `data/follow-up-protocols.json`：每条 `applicableStageIds` 无条件校验存在于 `data/stages.json`（无阶段识别包不允许绕过）；每条 `abnormalityRules` 强制经 `inputSource` 显式绑定到具体 `collectionItemIds` 或 `derivedInputs`（且派生输入的 `sourceCollectionConceptCodes` 须在时点采集项中出现），并支持 `discontinuation-inquiry` 独立表达“尚未停药的停药询问”。
   - `data/summary-blocks.json`：限定三类只述临床态势的积木（`key-metrics-and-scores` 强制声明缺失展示策略、`multi-timepoint-trend`、`cross-period-lesion-comparison`），拒绝任何建议动作或额外字段。
   - `data/safety-declarations.json`：覆盖禁忌、禁止动作、红线阈值与数值目标四类条目，每条强制绑定 `citationClaimId` 与逐项一致的包内知识主张 `anchor`；官方包首期仅承载由包内已有知识主张直接支撑的数值目标，现有红线、质量收紧与禁忌保持原位置至 W5-5 统一迁移。
3. **跨模块只读端口 `DISEASE_PACK_DECLARATION_READ_PORT` 与启动期强校验**：在 `apps/server/src/modules/clinical-evidence/ports.ts` 定义 `DiseasePackDeclarationReadPort`（含 `getDeclaration`、`listEnabledDeclarations`、`findTriggerCandidates`），由 `DiseasePackDeclarationReadService` 提供深度冻结的不可变快照（经 `registry.getOrComputeDerived` 缓存）并在 `clinical-evidence` 模块注册阶段强制校验端口实现完整存在（缺失时启动失败，禁止静默空回退）。W5-3 启用表落地前，“已启用”按现行激活机制筛选 `active` 包，科室范围与全院一致且后续保持端口签名不变；`findTriggerCandidates` 的主诉文本仅按制品自身 `pack.conceptVocabulary.nodes[].synonyms` 确定性匹配（不读医院叠覆词表、不匹配 `displayZh`，零模型调用、零数据库写入）。本记录延续并补充 [专病包纯数据格式、三层叠覆与受控运行时](2026-11-24-disease-pack-format-and-runtime.md) 与 [专病包制品格式 v2、安全归档读取与单一加载器](../../proposed/architecture/2026-12-09-disease-pack-v2-artifact-and-single-loader.md)。

## Alternatives considered

- **直接在 `diseasePackManifestSchema` 上为新清单字段加 `.default(...)`**：实现简单，但会改变旧 v2 制品规范化后的 JSON 键集，导致字节未变的旧制品 `contentHash` 漂移并使既有持久化审批在重启后失效，因此放弃。
- **允许消费方直接注入 `DiseasePackRegistry` 读取新数据节**：会暴露注册服务内部可变缓存与写方法，破坏模块边界且难以在 W5-3/W5-4/W5-6 平滑切换启用表与懒加载实现，因此改为独立只读端口 `DISEASE_PACK_DECLARATION_READ_PORT`。
- **将主诉文本匹配扩展到医院叠覆词表或节点 `displayZh`**：会违背“主诉只按包词表同义词确定性匹配”的契约边界，且可能因展示名过宽引入误召回，因此严格收敛至制品自身词表的 `synonyms`。

## Consequences

- 历史 v2 制品（如 `synthetic-test-syndrome-pack`）在不改动磁盘文件的情况下保持原 `contentHash` 与重启审批恢复，新增清单字段或新数据节的包则自动脱离 v1 指纹回退路径。
- 下游 W4（随访计划、诊前追问、门诊摘要积木）与 W5（选包、绑定、槽位仲裁）后续接入时只需依赖 `DISEASE_PACK_DECLARATION_READ_PORT`，无需触碰 `DiseasePackRegistry` 内部实现。
- 所有向 `createClinicalEvidenceModule` 注入自定义 `ClinicalEvidencePort` 替身的测试均须显式提供 `packDeclarations`，与 `ModuleHost` 强类型端口注册纪律保持一致。
