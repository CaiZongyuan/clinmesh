# Agent Note: 报告更正语义、同事务更正钩子与已阅复核授权扩展点

Status: implemented

## Problem

既有医技四类路径在报告更正与已阅复核上存在四处结构性缺口：

1. 检验、放射、病理更正后仍写入 `DiagnosticReport.status=final`，功能检查缺少更正入口，且四类更正均未向其他模块提供同事务“报告已更正”通知，下游临床闭环无法在更正发生时原子重开复核任务。
2. 检验与功能检查更正时若将未变化项目或新增项目一并标为 `Observation.status=corrected`，会违背 FHIR R5 对 `corrected`（已签结果因纠错修改）的语义约束。
3. 报告已阅硬编码校验“原开单医生”且仅接受 `final` 报告，既无法兼容门诊转交与住院病区池责任医生，也无法在不打破模块边界的前提下支持完诊后报告复核闭环。
4. `CommandExecutor` 命中既有幂等回执时直接返回历史结果，若不先校验当前授权与当前报告指针，交班失权岗位、被撤销的复核授权岗位或已被取代的旧报告仍可能通过原幂等键拿到 `200`。

## Decision

在 `diagnostics` 模块与内核命令执行器中确立统一的报告更正、同事务钩子与已阅复核裁决契约：

1. **四类报告更正统一产出 `corrected` 与按项区分 `Observation.status`**：检验、放射、病理与新增功能检查更正（`examination-report.correct`，仅限人类管理员按报告编号操作）均产出 `DiagnosticReport.status=corrected` 并支持对 `final | amended | corrected` 连续更正；被取代旧报告拒绝再次更正或已阅（`409 WORKFLOW_CONFLICT`）。检验与功能检查在生成更正版 `Observation` 时逐项对比前版结果值：仅值确有变化的项目写 `corrected`，值未变化的项目及功能检查中旧报告未出现的新增结果编码按 FHIR R5 写 `final`；临床事实总账（[clinical-fact-ledger.ts](../../../../packages/core/src/clinical-fact-ledger.ts)）将 `corrected` 报告与观察映射为 `recordStatus=corrected` 并保持可参与评分与临床质控红线。
2. **同事务 `DIAGNOSTICS_REPORT_CORRECTED_HOOK` 在修订链落盘后发布**：在 [diagnostics/ports.ts](../../../../apps/server/src/modules/diagnostics/ports.ts) 定义 `DIAGNOSTICS_REPORT_CORRECTED_HOOK` 并在 [diagnostics/module.ts](../../../../apps/server/src/modules/diagnostics/module.ts) 声明 `publishesHooks`。四类更正路径统一在创建 `Provenance`、写入线性修订表并切换申请当前报告指针之后、同一 SQLite 事务提交之前发布该钩子，确保订阅方在同一事务内读到的申请指针与修订边均已是更正后的状态。
3. **已阅走访问裁决与报告复核授权扩展点，并保护同键重放**：在 [clinical-request-kernel.ts](../../../../apps/server/src/modules/diagnostics/application/clinical-request-kernel.ts) 统一五处已阅入口（门诊四类与住院检查）的权限判定，优先由 `ACCESS_JUDGMENT_PORT` 裁决当前岗位对申请所属门诊病例或住院记录的写权限（住院限定 `inpatient-doctor`），未通过时咨询经 `DIAGNOSTICS_PORT.registerReportReviewAuthorizer` 注册的可插拔扩展点（默认空集合，由高层模块在 `link` 阶段注册、`shutdown` 阶段注销）。任何有权岗位对当前报告重复已阅均幂等返回首次已阅事实且不新建记录；在 [command-executor.ts](../../../../apps/server/src/kernel/command-executor.ts) 为 `CommandInvocation` 增加可选 `beforeReplay` 钩子，五处已阅入口均在重放既有幂等回执前先校验当前授权与目标报告是否仍是当前报告，未通过时分别返回 `403 ROLE_NOT_ALLOWED` 或 `409 WORKFLOW_CONFLICT`。

衔接 [系统主体与管理员更正](2026-12-08-system-principals-and-admin-report-correction.md)、[诊疗责任团队、五层访问判定服务与 FHIR 作用域过滤](2026-12-09-care-team-access-judgment-and-fhir-scope.md) 与 [内核同事务领域钩子机制](2026-12-08-kernel-in-transaction-hooks.md)。

[闭环复核](../../../../apps/server/src/modules/longitudinal-care/module.ts)通过医技端口在事务外准备素材可用性，在同一命令事务内重验当前权限和版本、复用医技已阅逻辑并追加本人事件。不同医生可能复用同一条医技已阅，签批依据须另按操作者和执业岗位查找。沿用 0166 的关联事件历史可以保留交接前的核对证据，且无须改写旧版已阅。本人事项由有效版本与当前责任推导，交接后无需搬移待办副本。备班接手保留原主诊团队记录，闭环按最近生效的接手岗位裁决本人核对，避免提前结束整个团队。医技原已阅可重放，新增本人事件仍须通过报告内容和素材门禁。阅片先按原病例权限读取，只有权限拒绝才查询该申请的报告复核授权，以保留常规读取的 SQL 预算。

## Alternatives considered

- **在 `diagnostics` 内直接依赖高层复核闭环表判断是否放行完诊后已阅**：会造成下层领域模块反向依赖上层闭环模块，破坏分层边界；通过 `registerReportReviewAuthorizer` 反演依赖后，未安装闭环模块时保持默认空集合与既有访问裁决行为。
- **通过异步 Outbox 事件而非同事务钩子通知报告更正**：会导致报告更正提交成功但下游复核重开滞后或中间窗口不一致；同事务钩子保证更正与下游闭环状态变更共享原子性，且在修订链与指针更新之后触发避免订阅方读到陈旧状态。
- **在 `CommandExecutor.execute` 外部提前做已阅权限和状态检查**：会违背既有“不在 `CommandExecutor.execute` 之前隐含可变状态检查”的约定，且容易与事务内并发写入产生竞态；通过 `CommandInvocation.beforeReplay` 在同一事务内、命中既有回执后显式校验，既不影响终态 Scenario Run 的常规命令回放，又封堵了已阅同键重放绕过当前裁决的漏洞。

## Consequences

- 上层报告复核闭环可直接订阅 `DIAGNOSTICS_REPORT_CORRECTED_HOOK` 并注册 `registerReportReviewAuthorizer`，无需修改 `diagnostics` 内部实现即可实现完诊后更正重开与备班授权复核。
- 交班失权医生、被撤销复核授权的岗位以及已被新更正取代的旧报告，无论使用新幂等键还是重放原幂等键都会被一致拒绝（`403` / `409`）；仍具备权限且针对当前报告的重复已阅保持幂等返回首次记录。
- FHIR R5 侧的 `Observation.status` 准确区分纠错项（`corrected`）与未变／新增项（`final`），同时保留临床事实总账对更正报告的一致派生。
