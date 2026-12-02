# 仿真与评测域（Simulation & Evaluation）

本上下文定义 ClinMesh 的可重复合成医院运行环境、数据世代隔离、合成病例与隐藏真值、虚拟患者、结果解析快照、公开去标识影像／病理素材及受测智能体边界。医院临床业务术语见[医院业务域词汇表](../clinical-his/GLOSSARY.md)。

## 仿真环境与世代

**Workspace**:
一组彼此隔离的医院仿真事实和参与者上下文。一个 **Workspace** 可以经历多次重置，但同时只有一个活动数据世代。
_Avoid_: Tenant, database, session

**Epoch**:
**Workspace** 内一次不可复用的数据世代。重置产生新 **Epoch**，旧 **Epoch** 的结果不能改变新 **Epoch**。
_Avoid_: Reset version, generation number

**Scenario**:
版本固定的初始事实、**Hidden Fact**、时间、外部行为规则和允许动作集合。修订产生新版本，已经开始的 **Scenario Run** 继续绑定原版本。
_Avoid_: Seed, fixture, demo data

**Scenario Run**:
一个 **Scenario** 在某个 **Workspace**/**Epoch** 中的一次执行，由一个或多个参与者产生有序行动和结果。
_Avoid_: Session, chat, test

**Virtual Time**:
**Scenario** 中业务事件发生所依据的医院时间。它与系统接收请求和执行安全控制所用的真实时间不同。
_Avoid_: Server time, created time

**Hidden Fact**:
**Scenario** 预先定义、普通参与者必须通过合规观察才能发现的事实。
_Avoid_: Secret, hidden field

**Reveal Policy**:
**Scenario** 中规定哪些合规观察会把 **Hidden Fact** 转化为参与者可见业务证据的规则。
_Avoid_: Scoring rule, direct hidden access

**Hospital Baseline**:
**Scenario** 采用的虚构医院类型、所属地区和政策生效日期。它限定组织、目录、价格和地域规则，不能被解释为全国统一医院模型。
_Avoid_: Generic Chinese hospital, live policy

**Reference Data Package**:
构建 **Scenario** 时使用的版本固定 **Reference Data Release** 与审核映射集合，并保留来源、地域、有效期和使用条件。它不是运行中的医院事实，也不是完整 **Scenario**。
_Avoid_: Seed, live catalog, Scenario

**Reference Data Release**:
一次不可变发布的规范化参考术语或目录数据及其来源清单。它是 **Scenario** authoring 输入，不表示某所医院已经启用其中项目。
_Avoid_: Hospital Baseline, live catalog, patient fact

## 合成病例与虚拟患者

**Generation Batch**:
一次受控生成请求产生的一组合成患者及其共同来源参数。**Generation Batch** 只表达 provenance，不是患者生命周期，也不决定患者是否进入业务流程。
_Avoid_: Patient library, review batch, lifecycle

**Synthetic Patient Profile**:
可复用的合成患者身份、来源病史和业务展示信息。它独立于活动 **Epoch**，尚未发起就诊时不等同于运行中的医院患者身份或 **Virtual Patient**。归档后不再出现在当前患者库，其来源事实仍保留供旧轮次追溯。
_Avoid_: Patient Identity, Virtual Patient, Scenario Dataset

**Synthetic Patient Library**:
一个 **Workspace** 中全部 **Synthetic Patient Profile** 的持久集合。患者未被选入就诊不会因此被丢弃，**Generation Batch** 仅作为其来源维度。
_Avoid_: Generation Batch, Scenario Dataset list, queue

**Profile Revision**:
**Synthetic Patient Profile** 一次不可覆盖的修订。修订不改写已经创建的患者、挂号或就诊事实，只影响之后的业务物化。
_Avoid_: FHIR resource version, Dataset version, overwrite

**Index Encounter**:
Synthea 来源时间线中最后一次具有诊断、检验、用药、操作或明确就医原因的临床就诊。它定义待诊断的本次就医，不等同于 ClinMesh 后续创建的本院就诊。
_Avoid_: Latest event, local Encounter, visible history

**Visible Source History**:
**Index Encounter** 之前允许临床参与者查看的本地化 Synthea 来源资源及其时间线投影。它是外部合成病史，不表示本院实施过这些诊疗活动。
_Avoid_: Local FHIR record, Case Truth, imported Encounter

**Case Truth**:
由 **Index Encounter** 及其关联来源资源组成的本次病例客观依据。它供仿真器使用，管理员可在病例核对入口只读查看；它不是临床参与者可直接读取的病历记录，也不能通过普通 HIS、FHIR、历史详情或 Agent 接口返回。
_Avoid_: Clinical Record, answer key endpoint, Visible Source History

**Synthetic Case Instance**:
绑定一个不可变 **Profile Revision**、**Case Truth**、病例类型和可见历史清单的合成病例实例。普通业务只能开始一次；管理员可在新 **Epoch** 中重放同一不可变修订。
_Avoid_: Synthetic Patient Profile, local Encounter, Scenario Dataset

**Authored Case Pack**:
一组版本固定、可按统一编译边界生成多个 **Synthetic Patient Profile**、**Synthetic Case Instance**、**Visible Source History**、结构化分阶段 **Case Truth** 与模板 **Patient Persona** 的作者合成病例集合。准备只建立病例来源与就绪状态，不产生本院诊断、检查检验报告、医嘱、手术或费用。
_Avoid_: Seed script, fixture dump, runtime clinical record, Synthea batch

**Golden Case**:
用于验证专病包临床一致性和异常陷阱防线的版本冻结合成病例集合，全部预期检验检查结果预先写入 **Case Truth** 并在开单后按阶段精确显现；未预置项目不兜底生成正常参考值或调用模型。
_Avoid_: Ad-hoc demo seed, mutable test patient, model-guessed fallback

**Patient Persona**:
扮演患者所依据的版本固定档案，包含性格、表达方式、健康素养、症状体验、主诉、开场陈述和自知病史。它描述患者知道的自身情况，不直接命名尚未获知的本次疾病。
_Avoid_: Case Truth, diagnosis note, chat transcript

**Persona Revision**:
一次不可覆盖的 **Patient Persona** 生成或人工编辑结果。病例绑定所选修订，后续修订不改变已经开始的患者表现。
_Avoid_: Editable prompt output, Case revision, overwrite

**Virtual Patient**:
由版本固定的 **Patient Persona** 驱动、可供参与者完成诊疗流程的患者表现。**Virtual Patient** 不是真实患者，也不等同于 **Scenario** 或医院患者身份。
_Avoid_: Real patient, chatbot, Scenario

## 结果解析、公开素材与评测主体

**Investigation Generation Capability**:
一个具体病例与检验项目组合能否从 **Case Truth** 或已配置的受限生成器产生结构化结果的能力事实。它不等同于项目存在于全局参考目录。
_Avoid_: Reference catalog availability, Laboratory Request status, generated result

**Investigation Result Snapshot**:
针对一个 **Synthetic Case Instance**、固定医院服务定义和申请前临床证据首次成功解析或生成的不可变结构化结果。同一申请的重试和证据相同的新 **Epoch** 重放复用该结果；新增正式证据后的复查形成新的快照。
_Avoid_: Live laboratory result, mutable simulator response, unsourced normal fallback

**Adult Reference Baseline**:
由医院服务冻结的版本化成人参考规则为适用患者确定性生成的合成健康检验结果。它只在没有精确 **Case Truth** 时使用，不兼容事实、患者不适用或规则缺失都会失败。
_Avoid_: Unsourced normal fallback, hospital LIS reference interval, disease model

**Imaging Asset**:
清单登记的一套去标识真实影像及其来源、许可、输出哈希、结构化标注和 **Report Content Revision**。它是“只使用合成数据”规则下唯一的真实数据例外，不携带患者身份或病史，也不是本院某次检查的事实。
_Avoid_: Imaging Study, attachment, patient record, PACS object

**Imaging Catalog**:
仓库公开提交的 **Imaging Asset** 清单与病例匹配规则。像素和来源原始文件不在其中，由同步命令按清单拉取到本地素材目录。
_Avoid_: Asset directory, reference database, image archive

**Report Content Revision**:
**Imaging Asset** 的一份中文报告内容及其核对记录。只有通过自动一致性核对并经人工复核通过的修订才算已发布；它不是本院对某位患者签发的报告。
_Avoid_: Diagnostic report, report version, draft

**Imaging Preparation**:
为一个 **Synthetic Case Instance** 的每项影像检查按来源编码确定素材、冲突或不支持原因的不可变结果。病例开始前随清单更新，开始后形成的 **Imaging Binding** 只能追加。
_Avoid_: Matching guess, normal fallback, order-time lookup

**Imaging Binding**:
一个已开始病例的某项检查与 **Imaging Asset** 及其 **Report Content Revision** 的固定对应关系。它只在管理员边界可见，重试、重放和后续清单变化都不更换它。
_Avoid_: Asset link in clinical DTO, study reference

**Slide Asset**:
病理素材清单登记的一张去标识真实 H&E 数字切片及其来源、许可、层级与摄取参数、输出哈希、来源临床字段和 **Report Content Revision**。它只含组织金字塔层级，最高 20 倍；与 **Imaging Asset** 属于同一窄例外，但登记在独立的病理素材包中，单独安装、修复和备份。
_Avoid_: Whole slide file, label image, pathology report, Imaging Asset

**Evaluation Subject**:
在受控评测运行中接受临床能力评估的受测智能体。它运行在独立的 **Epoch** 中，严格受限于与人类医生相同的 **Reveal Policy**，与 **Virtual Patient** 对接完成完整诊疗闭环。
_Avoid_: Clinician Assistant, test runner, simulator

**Agent Output Scorer**:
对照患者 **Clinical Fact Ledger** 与专病任务评分量表对 Agent 临床文书或建议输出执行正分覆盖与漏报扣分双轨核算、单独列出捏造临床事实并按字符差异统计医生逐字段增删改幅度的评测能力；未跑分输出默认显式标为未评测，真实模型评测须具备当次运行的明确授权许可。
_Avoid_: Undifferentiated single composite score, unverified external history counted as ground truth, unauthorized live-model benchmark run

**Activation Gate**:
专病包启用前经由真实 HTTP 或 CLI 入口执行的纯机器离线考卷门禁（含六类病种考题与七类公共陷阱题），不及格或导致已有包回退时阻止启用，与主观 **Agent Output Scorer** 解耦。
_Avoid_: LLM judge, runtime live exam

**Standardized Exam Report**:
每次运行包考卷门禁时由平台确定性生成的结构化审计报告，汇总黄金基准零差异校验、独立加包对平台与合同的零改动审计、已有包回退检查、不挑来源系统结论及按五层归类的失败明细。
_Avoid_: Prose summary, subjective score blend
