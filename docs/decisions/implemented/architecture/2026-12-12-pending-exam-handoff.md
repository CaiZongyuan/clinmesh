# Agent Note: 门诊完诊与在途检查责任分离

Status: implemented

## Problem

就诊结束不等于所有报告都已送达。只放宽完诊条件会让迟到的结果失去责任人，也可能过早锁定场景运行。

## Decision

复用[照护团队写入端口](2026-12-10-longitudinal-care-team-write-port-and-access-judgment.md)与[医技报告钩子](2026-12-10-diagnostics-report-correction-and-review-authorization.md)。预检只读，提交事务内核验申请、建环并写主诊及 Task。闭环与 Task 共用编号，历史版本也按闭环主体而非患者或原就诊裁决。申请保留独立记录，按报告版本追加关联，只有终态报告覆盖的申请才退出待回集合。

## Alternatives considered

异步建环会在完诊和责任建立之间留下空窗；按报告计数会漏掉一份报告覆盖多项申请或同一申请多次回报的情况。

## Consequences

未结闭环阻止场景完成。关闭模块时报告仍须出齐且已阅，其他完诊门禁不变。见[门诊业务流程](../../../architecture/outpatient-workflows.md)。
