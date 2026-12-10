# Agent Note: 专科动作上下文与历史提示兼容

Status: implemented

## Problem

通用提示时点中的专科枚举会迫使每个新专科修改平台联合类型。直接删除旧值又会使提示快照、忽略记录和持久回执失去可读性。范围来自 [W5-2b2](https://github.com/CaiZongyuan/clinmesh/issues/837)。

## Decision

生命周期保留平台枚举；专科提示用 `timing=action` 与 `actionContext` 精确匹配包声明。`actionId` 只引用平台登记的既有业务动作，平台持有主体和质控 gate 的绑定，包只提供上下文键和数据规则。动作查询仍执行原质控，包停用不改变正式写关口。

旧时点通过独立兼容投影转换为动作结构，保留卡片编号和审计引用；新上下文标识包含动作与上下文键，避免缓存、卡片与审计相互覆盖。存储约束同时容纳历史值与通用动作标记，表重建逐列保留旧记录。旧写请求先恢复共享 Command 中已有回执，缺回执时拒绝当前 schema 已移除的时点。

## Alternatives considered

- 继续向通用枚举添加专科项：不能满足包扩展边界。
- 让包提供路由或 gate：会扩大写权限与安全控制面。
- 重写历史卡片编号、忽略记录与审计链：没有必要，且增加责任记录失配风险。

## Consequences

HTTP 与 CLI 共用动作上下文的 JSON 查询编码；前端缓存包含完整上下文。合成上下文通过真实 HTTP 命中提示，迁移与备份恢复保持历史数据哈希，原 PCI 入口在包停用时继续阻断。此决策细化[一期提示与考卷决策](2026-11-26-dsap-phase1-clinical-packs-and-exam-gate.md)的时点扩展边界，当前合同归[临床决策支持](../../../architecture/clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)。
