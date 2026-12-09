# Agent Note: 诊疗责任团队、五层访问判定服务与 FHIR 作用域过滤

Status: implemented

## Problem

原有权限校验分散在各业务模块中：部分路由仅按 `roleCode` 或 `ward_id` 放行，缺少统一的诊疗责任归属事实源；跨科室、跨病区交接后缺少 72 小时只读窗口；非临床岗位（收费员、发药药师、检验技师、病案员、医保办、管理员）对临床数据与 `/fhir/R5/*` 接口缺乏按真实业务任务与实体边界下推的统一访问判定。

## Decision

建立以 `identity` 模块为唯一归属的诊疗责任表、五层访问判定服务与 L0 FHIR SQL 过滤契约：

1. **诊疗责任权威表与显式转交**：新增迁移 [0148_care-team-assignment.sql](../../../../apps/server/drizzle/0148_care-team-assignment.sql)，以 `care_team_assignment`（归属 `identity`，不新增跨模块 SQLite 外键）统一记录门诊与住院的个人责任、单元池、交接只读窗口与随访角色，并在 7 个核心生命周期写点同事务同步写入；开放 `care-team.list` 与 `care-team.transfer`（支持模块注册转交拦截扩展点），同步更新门诊本体与 CLI Skill。
2. **五层访问判定与 SQL 列表下推**：在 [access-judgment-service.ts](../../../../apps/server/src/modules/identity/application/access-judgment-service.ts) 实现 `ACCESS_JUDGMENT_PORT`，按系统范围、管理员隔离、个人责任（含 72 小时交接只读窗口）、科室/病区单元池、以及由 `outpatient`、`inpatient`、`pharmacy`、`billing`、`diagnostics`、`drg-cn` 六模块注册的任务关联贡献者五层规则判定读写与认领权限；所有列表查询经 SQL `WHERE` 谓词下推，不先查全表再在内存过滤。
3. **L0 FHIR 作用域下推与脱敏**：在 [fhir-access.ts](../../../../apps/server/src/kernel/fhir-access.ts) 定义 `FHIR_ACCESS_PREDICATE_PORT`，并在 [fhir-repository.ts](../../../../apps/server/src/infrastructure/sqlite/fhir-repository.ts) 的 `read`、`search`、`history` 与 `_include`/`_revinclude` 路径执行数据库侧过滤；越界单资源读按 404 不泄露存在性，`AuditEvent` 非管理员仅见本人事件，`registrar` 仅读 `Patient` 基础人口学及合成元数据扩展。
4. **前端交接只读提示**：在门诊与住院详情契约暴露 `careTeamAccess`，前端在处于交接只读窗口时在患者头栏展示统一只读徽章并隐藏写入控件。

衔接 [系统主体与管理员更正](2026-12-08-system-principals-and-admin-report-correction.md) 与 [预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)；纵向主体写入端口、备班医生个人责任层与纵向单元池裁决的扩展规则见 [纵向照护团队写入端口、备班个人责任与纵向单元池访问裁决](2026-12-10-longitudinal-care-team-write-port-and-access-judgment.md)。

## Alternatives considered

- **各模块继续维护本地 SQL 责任过滤**：会导致门诊、住院、检查、收费与 FHIR 接口对同一患者的可见性与 72 小时交接窗口出现漂移，也无法支撑跨模块列表游标一致性。
- **在 HTTP 路由层先查全表再按内存逐条过滤**：会破坏 SQL 分页与 `total` 统计准确性，并在大样本下放大延迟，不符合查询计划下推约束。

## Consequences

- 跨科/跨病区越权读写与越权 FHIR 探测统一由 `ACCESS_JUDGMENT_PORT` 拦截，管理员默认不读取临床业务患者与 FHIR 临床资源（仅在显式授权真实评测场景或 `AuditEvent` 查询中放行）。
- 住院转科接收后，原病区医护在 72 小时内自动进入只读视图，超期自动失效，不再需要手动撤销历史权限。
