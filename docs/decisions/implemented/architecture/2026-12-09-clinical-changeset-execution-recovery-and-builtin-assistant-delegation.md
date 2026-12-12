# Agent Note: 待签批变更签批执行、失败恢复与内置助手委托会话

Status: implemented

## Problem

待签批变更基座落地后，医生仍缺少统一的签批前临床规则预演、原子冻结与按步次逐组执行内部临床命令的闭环，也缺少住院医嘱与出院组的内部执行器、失败组原键重试与同事接手恢复机制以及进程中断重启后的自动收口；与此同时，内置临床助手仍依赖传统医生会话上下文与表单代填路径，尚未与外部授权隔离、按对话锁定执业岗位并在网关层落实固定的只读／提出权限规则。

## Decision

静默写事务的连接与主库冻结校验由[隔离副本预演决策](2026-12-12-isolated-changeset-preview.md)补充，静默回滚、按组执行和恢复语义不变。

在 `clinical-proposal`、下层临床域、内核与 `agent-runtime` 之间完成签批执行、恢复与内置助手委托会话闭环：

1. **签批前预演、原子冻结与门诊／住院内部执行器**：新增目录操作 `clinical-changeset.sign.preview` 与 `clinical-changeset.sign`；在 [clinical-proposal-service.ts](../../../../apps/server/src/modules/clinical-proposal/application/clinical-proposal-service.ts) 实现零写副作用的写事务回滚静默预演（按工作区串行队列执行并在单次持锁超过 80ms 时熔断降级至静态预检，返回基于当前修订号与载荷哈希的一致性摘要及逐组临床告警）与单事务原子冻结（校验修订号、预演摘要与主诊所有权）；门诊五类组与住院医嘱（开立／停嘱／住院检查）／出院组分别通过 L2 单向执行端口在独立事务内按步次逐组执行，并在 `Provenance` 中同时记录签批医生与起草智能体。
2. **失败恢复、同事接手、中断启动恢复与白名单遥测**：新增目录操作 `clinical-changeset.recover`，支持原执行医生原键查回执／重试、退回草稿重签、保留冻结列丢弃以及同访问范围同事接手（先查原回执防重复提交，再在单事务内延迟自引用取代旧组并继承原起草智能体溯源）；在 [runtime.ts](../../../../apps/server/src/runtime.ts) 启动任务首位注册 `executing-changeset-recovery` 扫清中断残留组；在 [telemetry-metrics.ts](../../../../apps/server/src/kernel/telemetry-metrics.ts) 与 OpenTelemetry 埋点仅记录白名单属性与耗时指标，零患者敏感信息泄漏。
3. **内置助手固定主体、对话级委托会话与表单代填边界**：新增迁移 [0152_clinician-assistant-actor.sql](../../../../apps/server/drizzle/0152_clinician-assistant-actor.sql) 回填固定主体 `actor-clinician-assistant`；在 [agent-action-proposal-context.ts](../../../../apps/server/src/kernel/agent-action-proposal-context.ts) 与 [identity-service.ts](../../../../apps/server/src/modules/identity/application/identity-service.ts) 建立基于进程内 `WeakMap` 的不可伪造委托会话验证（实时校验医生登录会话与锁定执业岗位，医生他页切岗不影响当前对话，登出或停用立即失效）；网关层对内置助手固定放行只读查询、只读预演与提出操作并拒绝写预览记录的 `preview+write` 操作；在服务端工具与前端 [ui-agent-bridge.ts](../../../../apps/web/src/shell/ui-agent-bridge.ts) 建立体格检查起草红线与单轨工作面禁止表单代填的双层拦截。

衔接 [待签批变更基座与第 ② 档操作提议执行架构](2026-12-09-clinical-proposal-and-tier2-agent-action-proposals.md) 与 [诊疗责任团队、五层访问判定服务与 FHIR 作用域过滤](2026-12-09-care-team-access-judgment-and-fhir-scope.md)。

## Alternatives considered

- **在单一大事务内一次执行全部待签批组**：一旦后续非原子组或住院医嘱部分失败会连带回滚已完成的临床记录并拉长 SQLite 写锁持有时间，无法支持逐组幂等回执与同事接手恢复。
- **让内置助手直接透传医生登录 Cookie 或复用外部授权表**：透传医生 Cookie 会丢失委派与起草溯源且让助手越权触达人类专属签批操作；复用外部授权表则会把内置助手与外部集成开关耦合，违背固定规则隔离原则。
- **仅在前端提示词约束表单代填与体格检查边界**：单靠提示词无法阻止异常工具调用绕过边界，必须在服务端工具 Schema、前端桥接层与业务领域层三处协同拦截。

## Consequences

- 门诊完诊与住院离院同事务自动丢弃未签批草稿并记录审计，避免遗留陈旧待签批组；签批执行全程通过 L2 单向端口装配，保持模块依赖有向无环。
- 内置助手直出待签批变更、第 ② 档操作提议与照护团队工具，所有读写与提议审计均完整记录发起医生与委托会话编号，过渡期旧审批卡与旧写工具保持兼容直至后续统一拆除。
