# Agent Note: Clinician Assistant 的单一 Clinical Risk Tier 真源与审批边界

Status: implemented

## Problem

若助手、页面和 CLI 各自枚举高危动作，新操作可能漏掉确认门禁。风险等级也不能回答当前主体是否有权提交，或临床签名归谁。

## Decision

`hisOperationCatalog` 的 `risk` 是操作风险分级唯一真源，`risk: 'high-risk-write'` 不受第 ② 档免审批设置影响。人类 CLI 的 `--yes` 表示确认，不授予智能体权限。页面责任标记用于阻止代操作，不定义另一套风险等级。

本决定部分取代[前后端协作提案](../../proposed/architecture/2026-11-28-clinician-assistant-ui-sdk-park-bridge.md)的风险判定方式。内置助手经审批卡挂起、获批后代执行临床写入的路径已由[统一待签批变更](2026-12-06-unified-clinical-changeset-and-surface-projection.md)与[助手提议和页面人工责任](2026-12-10-assistant-proposals-and-human-page-responsibility.md)取代。医生在工作面本人签批，非临床工作偏好仍可经审批卡处理。脚本边界见[可选只读代码执行](2026-12-07-codemode-optional-readonly-policy.md)。

## Alternatives considered

按工具名另建高危清单会与操作目录漂移；将聊天批准等同于签批则跳过医生对工作面当前版本与临床提示的核对。

## Consequences

新增操作在目录声明风险和身份限制，投影端同时核验主体与授权。风险分级不能扩大助手的[实际能力范围](../../../architecture/agent-integration.md)。
