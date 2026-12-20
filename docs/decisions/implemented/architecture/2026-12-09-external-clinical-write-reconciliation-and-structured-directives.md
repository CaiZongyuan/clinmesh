# Agent Note: 待签批变更外部写端口绑定、对账冻结与结构化指令回执

Status: implemented

## Problem

在关闭药房或医技内置模块的专科轻切面或最小接入部署中，待签批变更的处方、无需用药与门诊检查组无法通过内置模块执行器直接落库，需要按运行时装配与内核窄端口能力声明动态绑定到外部写端口或结构化指令回执，并在外部写入结果不明、进程中断或重试乱序到达时避免重复提交与盲目放弃，同时保证已签批的外部处方／无需用药满足完诊条件且未确认录入的结构化指令能阻断完诊。

## Decision

在 `clinical-proposal` 模块扩展外部执行绑定、租约栅栏、对账冻结与结构化指令闭环：

1. **三态执行绑定选择与排序加固**：在 [changeset-rules.ts](../../../../apps/server/src/modules/clinical-proposal/domain/changeset-rules.ts) 按运行时装配与内核 `external-clinical-write` 窄端口注册表决定每组执行绑定（内置模块启用 → `internal-command`；否则对端非 `unconnected` 且能力声明支持该类写入 → `external-write-port`；否则门诊处方／无需用药／检查 → `structured-directive`；病历与诊断限定 `internal-command`），签批冻结后不可更改，并在不违反 `step_no` 先后的前提下将内部命令组排在外部写入组之前执行；外部与结构化指令组不参与写事务内真实命令预演，仅执行静态预检与门诊前序门禁。
2. **租约版本栅栏与对账冻结恢复**：在 [clinical-proposal-repository.ts](../../../../apps/server/src/modules/clinical-proposal/infra/clinical-proposal-repository.ts) 与 [clinical-proposal-service.ts](../../../../apps/server/src/modules/clinical-proposal/application/clinical-proposal-service.ts) 使用冻结业务确定性幂等键与递增 `lease_version` 作为条件更新栅栏（旧尝试晚到因租约不符自动忽略）；超时或不明时先按原键查询回执，仍不明或进程中断重启时转入 `ambiguous` 与 `reconciliation_state = 'frozen'` 且变更进入 `attention-required`（不回滚已提交组）；处于 `executing` 或对账冻结的外部组禁止重试、接手或放弃（数据库触发器与服务端双守卫，409 `CHANGESET_GROUP_RECONCILIATION_FROZEN`），同槽位禁止新建草稿（409 `CHANGESET_ATTENTION_REQUIRED`），仅允许经医生人工核实提交对账结论（`confirmed-applied` / `confirmed-not-applied`）离开冻结。
3. **结构化指令回执、用药结论端口注入与完诊门禁**：走 `structured-directive` 的组在签批执行时落盘 `clinical_directive_receipt` 即置 `committed`，并通过仅限人类门诊医生的 `clinical-changeset.directive.acknowledge` 记录已录入医院系统声明；在 [module.ts](../../../../apps/server/src/modules/clinical-proposal/module.ts) 向门诊模块注入 `OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT` 提供方，使关闭药房时已签批外部处方或无需用药满足完诊用药条件，同时扩展完诊门禁在存在未确认录入回执时返回 409 `ENCOUNTER_COMPLETION_BLOCKED`（稳定编码 `structured-directives-acknowledged`）并同步更新门诊业务本体与 CLI Skill。

4. **可抄录的冻结摘要**：生成指令时从当前 Epoch 绑定的医院目录、参考品规及病例可见的来源手术恢复名称，连同原有临床载荷冻结进回执；前端展示剂量、频次、途径、疗程、数量、给药说明，以及检查指征／病理目的和送检手术，避免内部 ID 取代可核对的临床信息。展示与确认仍使用同一份持久回执，不把人工录入声明转换成系统自动写入。

衔接 [待签批变更签批执行、恢复与内置助手委托架构决策记录](2026-12-09-clinical-changeset-execution-recovery-and-builtin-assistant-delegation.md) 与 [待签批变更基座与第 ② 档操作提议执行架构](2026-12-09-clinical-proposal-and-tier2-agent-action-proposals.md)。

## Alternatives considered

- **外部写入超时后自动换幂等键重发或自动放弃**：对端可能已实际执行并生成处方或检查申请，换键重发会导致重复开单，直接放弃会遗留幽灵医嘱并破坏临床责任边界。
- **在预演阶段提前调用外部写端口试探执行**：外部写端口处于 SQLite 写事务边界之外，无法回滚且引入网络抖动与写锁争用，因此外部与结构化指令组严格限于静态预检与前序门禁校验。
- **结构化指令签批后直接视为已录入医院系统放行完诊**：结构化指令仅生成供医生抄录或复制的临床摘要，未经医生显式确认录入即放行完诊会造成漏开单风险。

## Consequences

- 专科轻切面与最小临床部署在关闭药房／医技模块时即可通过统一待签批变更闭环签批处方、无需用药与门诊检查，外部写入具备确定性幂等、租约防乱序与人工对账兜底。
- 门诊完诊门禁新增 `structured-directives-acknowledged` 稳定条件并在本体与前端完诊清单中同步声明，所有外部写入与对账核实结论均进入审计链。
