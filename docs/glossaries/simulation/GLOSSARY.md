# 仿真与评测域（Simulation & Evaluation）

本上下文定义 ClinMesh 的可重复模拟医院运行环境、数据世代隔离、黄金病例与隐藏真值、虚拟患者、结果解析快照、病例素材绑定及受测智能体边界。医院临床业务术语见[医院业务域词汇表](../clinical-his/GLOSSARY.md)，数据资产、参考目录、医院配置包与外部病例来源术语见[数据资产与治理域词汇表](../data-governance/GLOSSARY.md)。

## 仿真环境与世代

**Workspace**:
一组彼此隔离的医院仿真事实和参与者上下文。一个 **Workspace** 可以经历多次重置，但同时只有一个活动数据世代。
_Avoid_: Tenant, database, session

**Epoch**:
**Workspace** 内一次不可复用的数据世代。重置产生新 **Epoch**，旧 **Epoch** 的结果与冻结配置不能改变新 **Epoch**，新 **Epoch** 的数据包升级也不回溯改写旧 **Epoch**。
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

**Business Clock**:
业务动作统一读取的医院时间来源：`sandbox` 世界取当前 **Epoch** 的 **Virtual Time**，`live` 世界取真实时间。随访、检查结果追踪等到期判定一律以它为准。
_Avoid_: Server time, system clock, wall clock

**Hidden Fact**:
**Scenario** 预先定义、普通参与者必须通过合规观察才能发现的事实。
_Avoid_: Secret, hidden field

**Reveal Policy**:
**Scenario** 中规定哪些合规观察会把 **Hidden Fact** 转化为参与者可见业务证据的规则。
_Avoid_: Scoring rule, direct hidden access

## 黄金病例与虚拟患者

**Golden Case**:
基于 **Case Source** 精制审核或人工编撰、版本锁定的可运行标准病例与专病评测基准，封装 **External History**、分阶段私有 **Case Truth**、**Patient Persona**、可选素材绑定与评测要点。它在启动 **Case Run** 前不等同于本院患者身份或运行就诊；用于专病包验证时，全部预期检验检查结果预先写入 **Case Truth** 并在开单后按阶段精确显现，未预置项目不兜底生成正常参考值或调用模型。
_Avoid_: Synthetic Case Instance, Synthetic Patient Profile, Case Source, local Encounter, ad-hoc demo seed, mutable test patient, model-guessed fallback

**Case Pack**:
一组版本固定、经过校验且可经 **Artifact Remote** 跨环境分发的 **Golden Case** 集合。安装或准备只建立病例来源与就绪状态，不产生本院诊断、检查检验报告、医嘱、手术或费用。
_Avoid_: Authored Case Pack, Seed script, fixture dump, runtime clinical record

**Case Run**:
某项 **Golden Case** 在特定 **Workspace** 与 **Epoch** 中物化执行的一次诊疗运行实例。管理员可在新 **Epoch** 中重放同一不可变版本的 **Golden Case**。
_Avoid_: Golden Case, Scenario Dataset, Generation Batch

**Exercise Termination**:
在仿真环境中显式结束某次 **Case Run** 演练并停止后续模拟交接的运行事实。它保留已产生的临床记录与审计，绝不等同于也不伪造临床上的 **Encounter Completion**。
_Avoid_: Encounter Completion, case deletion, forced diagnosis

**External History**:
**Golden Case** 中允许临床参与者查阅的既有外部或既往来源病史时间线投影。它源自只读不可变的 **Case Source**，不表示本院实施过这些诊疗活动。
_Avoid_: Visible Source History, Local FHIR record, Case Truth, imported Encounter

**Case Truth**:
某项 **Golden Case** 绑定用于驱动仿真解析与复盘核对的客观临床依据集合（可按诊疗阶段分层）。它供仿真器使用并仅在受控管理员核对入口只读查看，绝不通过普通 HIS、FHIR、外部病史或智能体接口返回。
_Avoid_: Clinical Record, answer key endpoint, External History

**Patient Persona**:
扮演患者所依据的版本固定档案，包含性格、表达方式、健康素养、症状体验、主诉、开场陈述和自知病史。它描述患者知道的自身情况，不直接命名尚未获知的本次疾病。
_Avoid_: Case Truth, diagnosis note, chat transcript

**Persona Revision**:
一次不可覆盖的 **Patient Persona** 生成或人工编辑结果。**Golden Case** 绑定所选修订，后续修订不改变已经开始的 **Case Run** 患者表现。
_Avoid_: Editable prompt output, Case revision, overwrite

**Virtual Patient**:
由版本固定的 **Patient Persona** 驱动、可供参与者完成诊疗流程的患者表现。**Virtual Patient** 不是真实患者，也不等同于 **Scenario** 或医院患者身份。
_Avoid_: Real patient, chatbot, Scenario

## 结果解析、素材绑定与评测主体

**Investigation Generation Capability**:
一个具体 **Golden Case** 与检验项目组合能否从 **Case Truth** 或受限基准规则产生结构化结果的能力事实。它不等同于项目存在于全局参考目录。
_Avoid_: Reference catalog availability, Laboratory Request status, generated result

**Investigation Result Snapshot**:
针对一个 **Golden Case**、固定医院服务定义和申请前临床证据首次成功解析或生成的不可变结构化结果。同一申请的重试和证据相同的新 **Epoch** 重放复用该结果；新增正式证据后的复查形成新的快照。
_Avoid_: Live laboratory result, mutable simulator response, unsourced normal fallback

**Adult Reference Baseline**:
由医院服务冻结的版本化成人参考规则为适用患者确定性生成的合成健康检验结果。它只在没有精确 **Case Truth** 时使用，不兼容事实、患者不适用或规则缺失都会失败。
_Avoid_: Unsourced normal fallback, hospital LIS reference interval, disease model

**Imaging Preparation**:
为一个 **Golden Case** 的每项影像或病理检查按来源匹配规则确定 **Imaging Asset** 或 **Slide Asset**、冲突或不支持原因的不可变准备结果。病例开始前可随清单更新，开始后形成的 **Imaging Binding** 只能追加。
_Avoid_: Matching guess, normal fallback, order-time lookup

**Imaging Binding**:
一个已开始 **Case Run** 的某项检查与特定 **Imaging Asset** 或 **Slide Asset** 及其 **Report Content Revision** 的固定对应关系。它只在管理员边界可见，重试、重放和后续清单变化都不更换它。
_Avoid_: Asset link in clinical DTO, study reference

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
