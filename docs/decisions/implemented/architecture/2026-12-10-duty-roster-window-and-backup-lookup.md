# Agent Note: 科室值班时间窗、备班查找与纵向单元池权限

Status: implemented

## Problem

纵向照护团队按执业岗位所属组织放行单元池，但跨科值班属于临时覆盖，不能靠长期新增岗位表示。升级调用方还需要按科室与业务时点稳定找到备班，且单主体裁决、患者查询与列表总数必须保持一致。

## Decision

`identity` 独占权威表 [duty_roster_entry](../../../../apps/server/drizzle/0154_duty-roster-entry.sql)，按工作区与 Epoch 隔离。时间使用 UTC 毫秒文本与左闭右开窗口；设置和撤销从 `BusinessClock` 取时间，不回退系统时钟。窗口校验在 `CommandExecutor` 执行体内完成，历史回执优先原样重放，避免过期或目标岗位后续变化使原意图无法恢复。

管理员设置、撤销与查询均列入人类专属操作黑名单，禁止任何智能体授权。设置和撤销遵循父规格的普通写入分级登记为 `risk: 'write'`，不进入智能体审批或提议通道。新设窗口不超过 7 天，目标限生效门诊医生与有效科室组织；组织属于 FHIR 逻辑引用，由应用服务在命令事务内核验。

值班只增加记录科室纵向单元池的读取、认领与患者级只读。备班记录只作为查找候选，事项接手仍通过既有照护团队写入端口赋权。主体级与患者级条件下推至 SQL，患者级值班与所属科室放行合并在同一个池查询内，保留既有查询预算。访问查询显式使用岗位时间窗部分索引，避免相关子查询随科室排班量增长；备班查找使用科室时间窗部分索引，并按开始时间、设置时间、记录编号升序取首条。

## Alternatives considered

- 为跨科值班增建执业岗位：会留下时间窗外仍生效的长期授权，也无法表达交班自动失效。
- 先读取全部患者或主体再逐项过滤：分页总数与排序可能泄漏未授权对象，且查询量随列表增长。
- 备班登记后立即授予科室单元池权限：混淆升级候选与具体事项责任，超出备班接手边界。
- 对患者访问单独增加一次值班池查询：能够放行但增加热路径语句数；合并池谓词复用已有索引与查询预算。

## Consequences

新增命令、返回 DTO 与错误码由 [duty-roster.ts](../../../../packages/contracts/src/duty-roster.ts) 和操作目录拥有，管理员用法见 [CLI Skill](../../../../apps/cli/skills/clinmesh-administrator/SKILL.md)。[DUTY_ROSTER_PORT](../../../../apps/server/src/modules/identity/ports.ts) 暴露只按工作区、Epoch、科室与业务时点读取的备班查找能力；访问边界归 [安全合同](../../../architecture/security-and-reliability.md#科室值班与备班)。该机制扩展 [纵向照护团队访问裁决](2026-12-10-longitudinal-care-team-write-port-and-access-judgment.md)，不改写照护团队来源或接手生命周期。
