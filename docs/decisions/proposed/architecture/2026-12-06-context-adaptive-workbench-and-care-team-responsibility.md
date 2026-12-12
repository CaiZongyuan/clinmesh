# Agent Note: 随访工作台、患者端与场景视觉边界

Status: proposed

## Problem

[门诊与住院工作面及照护团队责任](../../implemented/architecture/2026-12-06-context-adaptive-workbench-and-care-team-responsibility.md)已独立成决策。跨患者随访关注异常分流、容量与升级接收人，患者端则需要独立的身份、同意与结果放行边界。

## Proposal

随访中栏以异常队列和计划为中心，护士与备班按具体责任接续。临床面保留事实来源与必要合规标识，仿真导播控制与临床操作分离。患者端独立构建，院内核心持有同意、退订与结果放行状态。

## Alternatives considered

照搬门诊单患者布局不适合批量分流；共用职工端构建增加患者端依赖；只在院外中继保存授权无法与院内放行同事务核验。

## Acceptance criteria

异常有具名接收人，随访责任不授予处方权；退订后不继续触达，临床界面不混入演示控制。

## Risks

跨端共享基础设施可能混淆身份边界，过度精简视觉提示可能隐去事实来源。
