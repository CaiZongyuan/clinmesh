# Agent Note: 就诊事实的出处与版本

Status: implemented

## Problem

患者可以在一句话里更正多件事，也可以把本人病史改为亲属病史。按主体或概念覆盖会遗留已被纠正的值。按各消费方的读取时刻拼装多条记录，又无法复现交接或起草时看到的内容。

自由问诊和专病包都可能引入冻结词表以外的概念。患者核对页与医生交接区需要一致的中文名称，同时还要能直接比对词表里已有的概念与限定。

## Decision

[共享合同](../../../../packages/contracts/src/visit-facts.ts)用 `visitFactConceptSchema` 校验开放的命名空间键。键最长 128 个字符，类别后跟一个或多个点分片段。每段以小写英文字母开头，允许小写字母、数字和分隔词的短横线。`symptom`、`history`、`behavior`、`med` 分别承载症状、疾病史、生活行为和用药，`allergy` 承载过敏史，`procedure` 承载手术和操作史。家族史沿用疾病键，亲属由 `subject` 指定，例如母亲有哮喘记为 `history.asthma` 和 `mother`，更正亲属时可保留疾病键。

`visitFactVocabulary` 提供冻结用例直接比对的词汇，也是模型写入的首选。预问诊智能体（T09）按含义优先复用词表键，确无对应项时才创建新键。词表内只接受该键允许的限定，名称取自合同导出的 `visitFactConceptNames`，写入方不能覆盖。词表外须随事实保存单行中文名 `conceptName`（含汉字，最长 40 个字符），例如 `allergy.drug.penicillin` 对应“青霉素过敏”。限定 `q` 仅接受通用集合中类型正确的字段。写入和快照读取共用这些规则，核对与交接通过 `visitFactDisplayName` 取得显示名。

事实记录主体和四态。时间允许未知，范围保留上下限、单位与约数标记。模型负责理解语义。服务端对每条出处逐字查验，未上传的资料只作为带患者原话的线索保存。

[临床证据模块](../../../../apps/server/src/modules/clinical-evidence/ports.ts)拥有 [visit_fact_snapshot](../../../../apps/server/drizzle/0190_visit-facts.sql)。读写双方经 `VISIT_FACTS_PORT` 访问，隔离键为工作区、世代、患者和就诊标识。调用方从受信上下文绑定患者与就诊，门诊以挂号 ID 为就诊标识。命令事务内的写入接收有权读取原始记录的出处解析器，当前接诊医生的 [HTTP 适配器](../../../../apps/server/src/modules/clinical-evidence/http/visit-facts.ts)通过门诊端口取绑定会话指定轮次原答、分诊主诉，通过证据模块取指定版本资料的结构化识别结果。请求只携带定位信息及引文。未找到、越界、版本不符或片段不匹配时整批拒绝。

[存储实现](../../../../apps/server/src/modules/clinical-evidence/infra/visit-facts.ts)从空版本 0 开始，按 `expectedVersion` 检查并发冲突，每批追加一个不可变快照。新增分配 `factId`，更正携带原 ID 和完整新值，保留有序出处，末项指向本次修订依据。事实版本等于它最后一次变更时的就诊版本，修订链记录前后版本与更正出处。资料线索省略即沿用，传数组即整体替换，包括清空。

默认读取最新快照，`latestVisitFacts` 按稳定 ID 只取最高版本，独立事实即使概念相同也分别保留。显式指定版本时只返回该版快照，沿 `previousVersion` 能查回旧值。未问、不详与否认分别保存。

## Alternatives considered

将冻结词表用作封闭枚举会让耳鸣、心悸等常见主诉无法入库。对所有键开放全部限定则会放过跨概念误用，例如给头晕填写吸烟的当前状态。按完整键区分两种校验规则，既保留词表的约束，也让通用问诊独立于具体专病的采集策略。

复用[自报事实的采信链](2026-12-10-reported-facts-and-draft-adoption.md)会混淆患者更正和医生核验。只在[预问诊会话](2026-12-13-previsit-intake.md)上保存摘要则使就诊事实依赖具体问答流程，也无法标识同一版输入。

## Consequences

整版快照以额外存储换取一次读取即可复现同一就诊版本。资料识别与原话匹配仅证明出处存在，临床采信仍需独立核验。原始附件、影像及完整对话留在各自归属模块。合同和边界分别由[合同测试](../../../../packages/contracts/tests/visit-facts.test.ts)及[临时库 HTTP 测试](../../../../apps/server/tests/visit-facts-http.test.ts)验证。
