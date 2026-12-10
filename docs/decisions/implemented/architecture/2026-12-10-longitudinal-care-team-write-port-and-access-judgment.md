# Agent Note: 纵向照护团队写入端口、备班个人责任与纵向单元池访问裁决

Status: implemented

## Problem

W3 落地的 `care_team_assignment` 表与五层访问裁决仅覆盖门诊与住院两类主体的生命周期写点与访问边界：表中缺少检查结果闭环、照护计划与超时升级入池的来源取值与表级约束，`CareTeamWritePort` 未暴露纵向主体写入能力，访问裁决也未将备班医生（`backup-doctor`）纳入个人责任层或为闭环／计划／患者主体提供科室纵向单元池放行规则。若后续纵向模块直接写表或自行拼装过滤 SQL，会破坏 `identity` 对照护团队权威表的独占边界并导致单主体裁决与列表下推漂移。

## Decision

在保留 [诊疗责任团队、五层访问判定服务与 FHIR 作用域过滤](2026-12-09-care-team-access-judgment-and-fhir-scope.md) 既定门诊／住院规则的前提下，由 `identity` 独占扩展纵向照护团队存储、写入端口与访问裁决：

1. **权威表重建与存量兼容**：新增迁移 [0153_care-team-longitudinal-sources.sql](../../../../apps/server/drizzle/0153_care-team-longitudinal-sources.sql)，在 `PRAGMA foreign_keys = ON` 下重建 `care_team_assignment` 并于事务提交前通过 [database.ts](../../../../apps/server/src/infrastructure/sqlite/database.ts) 执行全量 `foreign_key_check`；`source_kind` 新增 `diagnostic-closure-open`、`orphan-claim`、`care-plan-activation`、`followup-claim`、`escalation-pool` 并在 [care-team.ts](../../../../packages/contracts/src/care-team.ts) 与 `clinmesh-doctor` Skill 同步；表级 `CHECK` 固定新来源与主体／角色对应关系并限定 `backup-doctor` 仅用于纵向主体；升级复制阶段对 `0148` 时期合法的旧组合（门诊／住院主体上的 `backup-doctor` 收敛至 `patient` 主体；非 `backup-doctor` 的 `escalation-takeover` 来源归一化为 `external-sync`）执行确定性无损转换。
2. **纵向主体写入端口与严格业务时钟**：在 [ports.ts](../../../../apps/server/src/modules/identity/ports.ts) 与 [care-team-service.ts](../../../../apps/server/src/modules/identity/application/care-team-service.ts) 扩展 `CareTeamWritePort` 的六类事务内同步写入能力（主诊、随访护士、纵向单元池、备班接手、更正重开恢复主诊、结束纵向主体）。时间戳严格只从 `BusinessClock` 读取并标准化为 UTC `Z`，不接受调用方覆写且禁止回退系统时钟（缺值报 `503 CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE`）；同一主体与岗位／科室在来源或引用变化时（如单元池转 `escalation-pool` 或随访护士由 `care-plan-activation` 转 `followup-claim`）在同事务内结束旧行并写入新来源行，同事件重放则幂等返回；恢复主诊在已有生效主诊时报 `409 CARE_TEAM_ASSIGNMENT_CONFLICT`。
3. **备班写权限隔离与纵向单元池裁决**：在 [access-judgment-service.ts](../../../../apps/server/src/modules/identity/application/access-judgment-service.ts) 与 [access-judgment-repository.ts](../../../../apps/server/src/modules/identity/infra/access-judgment-repository.ts) 将 `backup-doctor` 纳入个人责任层，生效期间对所接手纵向主体可读可写并获患者级只读，**仅接手闭环或计划的备班医生不获得整个患者的患者级写入（`evaluatePatientAccess.canWrite = false`）**，记录结束后立即失权；对 `diagnostic-closure`、`care-plan`、`patient` 的生效 `unit-pool`，按执业岗位所属组织（医院本级覆盖全院，不额外过滤 `location_id`）放行 `outpatient-doctor` 与 `followup-nurse` 的读取、认领与患者级只读，未成为个人成员前禁止写入；随访护士仍不能经单元池访问门诊或住院主体，管理员仍被全层拒绝。
4. **主体与患者级 SQL 下推一致性**：放宽 [fhir-access.ts](../../../../apps/server/src/kernel/fhir-access.ts) 的 `buildSubjectAccessPredicate` 至全部五类 `CareTeamSubjectKind`，`subjectKind = 'patient'` 及多态查询中的 `patient` 分支统一复用患者级读写规则，使 SQL 列表下推结果与逐条 `evaluateSubjectAccess` 判定完全等价且 `EXPLAIN QUERY PLAN` 全程命中 `care_team_*` 索引。

## Alternatives considered

- **仅在迁移时直接复制并放宽新 `CHECK` 约束**：虽然无需转换旧行，但会丧失数据库层对 `backup-doctor` 仅限纵向主体及 `escalation-takeover` 仅限备班医生的硬不变量守卫；采用复制期确定性转换兼顾旧库升级无损与新库严格不变量。
- **让备班医生通过 `evaluatePatientAccess` 沿用通用活跃个人行拿到患者级写权限**：会允许仅接手单一闭环或计划的备班医生经 `assertPatientWrite` 越权改写患者级其他临床关联；改为仅当 `backup-doctor` 直接接手 `patient` 主体时才授予患者级写权限，严格贴合最小权限边界。
- **在业务层允许调用方传入 `assignedAt` 或在无业务时钟时回退 `new Date()`**：会导致测试与仿真推进时落库时间偏离业务时钟；改为强制从业务时钟取值并在不可用时快速失败。

## Consequences

- 后续纵向业务切片（检查结果闭环、照护计划、随访工作项与升级）只需调用 `CARE_TEAM_WRITE_PORT` 与 `ACCESS_JUDGMENT_PORT`，无需触碰 `care_team_assignment` 表结构或复制权限 SQL。
- 本决策部分扩展并细化了 [诊疗责任团队、五层访问判定服务与 FHIR 作用域过滤](2026-12-09-care-team-access-judgment-and-fhir-scope.md) 的纵向存储与访问裁决规则；门诊与住院原有规则保持不变。
