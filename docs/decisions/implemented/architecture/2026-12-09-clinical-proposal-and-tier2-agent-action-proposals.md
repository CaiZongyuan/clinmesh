# Agent Note: 待签批变更基座与第 ② 档操作提议执行架构

Status: implemented

## Problem

原有临床工作流仅支持智能体在直调权限内调用既有草稿接口，缺少按就诊主体聚合的待签批草稿容器、字段级医生所有权锁定与客观体格检查起草边界；同时对于仅限人类或系统执行的第 ② 档目录操作，缺少可持久化的提议审批流、外部授权清单的“仅可提议”权限隔离以及免审批执行的进程内不可伪造分发与中断恢复机制。

## Decision

在 L3 业务域新增 `clinical-proposal` 模块，并在 L0 内核建立第 ② 档操作提议与审批执行闭环：

1. **L3 待签批变更模块（`clinical-proposal`）**：新增迁移 [0150_clinical-changeset.sql](../../../../apps/server/drizzle/0150_clinical-changeset.sql)，落盘 `clinical_changeset`、`clinical_changeset_group` 与 `clinical_directive_receipt` 3 张权威表及 7 个状态不可变／对账冻结／指令回执触发器；模块默认不进入预设启动清单（禁用时挂载 `503 MODULE_DISABLED` 守卫），启用后由 [clinical-proposal-service.ts](../../../../apps/server/src/modules/clinical-proposal/application/clinical-proposal-service.ts) 在 `link()` 阶段向下层门诊／医技／药事／证据模块注入旧草稿所有权守卫与报告入账过期钩子，并在体格检查起草中强制区分客观生命体征原值引用与禁止起草的检查发现字段。
2. **L0 内核第 ② 档操作提议与审批模式**：新增迁移 [0151_agent-action-proposal.sql](../../../../apps/server/drizzle/0151_agent-action-proposal.sql)，建表 `agent_action_proposal` 并为 `agent_grant_operation` 增加 `access_kind`（`'invoke' | 'propose'`）；在 [agent-action-proposal.ts](../../../../apps/server/src/kernel/agent-action-proposal.ts) 实现提议持久化、逐条／批量审批、禁止自审与五层访问判定过滤。
3. **免审批不可伪造分发、同事务栅栏与重启恢复**：免审批（`auto`）模式通过进程内 `WeakMap` 与 `AsyncLocalStorage` 绑定分发上下文（外部 HTTP 请求头无法伪造），在目标命令事务的 `beforeCommit` 钩子内条件更新提议为 `executed` 并作为同事务栅栏；启动期扫描未决免审批提议仅按原幂等键回填已有回执或标记 `failed`，绝不自动重跑；门诊完诊与住院离院同事务自动过期未决提议；`runtime-assembly.json` v2 扩展可选 `agentWriteApproval` 配置并在重启与安全模式回滚时完整保留。

4. **单轨工作面的输入保全与测试边界**：前端控制器及 Query 缓存为页面统一所有者；修订冲突不自动重放，保存失败向签批调用方传播，表单在服务端确认后才清空。旧私稿先按各自版本 schema 解码，再按目标组 schema 校验；含未完成内容的存储键整体保留并反馈，只有完整迁入成功的键才清除。测试通过真实控制器与 HTTP 边界故障注入验证输入保留、拒绝预演与显式重试，避免在测试 Provider 内复制临床状态机；当前合同见[前端状态所有权](../../../architecture/frontend-architecture.md#状态所有权)。

衔接 [统一临床变更集与操作面投影提案](../../proposed/architecture/2026-12-06-unified-clinical-changeset-and-surface-projection.md) 与 [诊疗责任团队、五层访问判定服务与 FHIR 作用域过滤](2026-12-09-care-team-access-judgment-and-fhir-scope.md)。

## Alternatives considered

- **冲突后换修订号自动重放医生编辑**：重新读取只能发现服务端新状态，不能证明目标字段未变化；无条件重放会静默覆盖其他医生内容。保留输入并显式核对的交互承担必要的冲突处理。
- **允许智能体通过特殊 HTTP 请求头直接免审批调用第 ② 档操作**：任何可序列化请求头均可被外部代理伪造，破坏网关身份边界与提议审计链路。
- **在进程启动期自动重放未决免审批提议**：中断前患者临床状态、主诊归属或授权状态可能已变化，盲目重跑会触发重复临床操作或越权写入。
- **直接覆盖门诊既有旧草稿接口而不加模块开关**：会影响尚未切入待签批工作台的默认部署路径，失去渐进启用与安全隔离能力。

## Consequences

- `clinical-proposal` 作为第 21 个规范模块（第 10 个 `domain` 模块）按需启用，开启后接管已由医生进入变更集的旧草稿槽位，未开启时旧草稿路径保持原状。
- 外部授权清单与审批设置矩阵严格排除高危写操作与人类专属操作，所有免审批执行、中断恢复与临床敏感读取均纳入防篡改审计链。
