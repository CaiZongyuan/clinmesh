# Agent Note: 院内接入评估清单、只读接口探测与共享 IP SSRF 守卫

Status: implemented

## Problem

试点部署前需以机器可读契约核对 11 类窄端口与环境约束，并提供严格只读的连通性探测；若各模块独立用字符串前缀判断私网或放任 URL 查询串持久化，将引发 IPv6 映射地址 SSRF 绕过、`fc*`/`fd*` 公网域名误判院内网与凭据落盘泄漏。

## Decision

落地 L0 共享位运算 IP／SSRF 守卫、11 类端口机器可读评估清单与受控白名单只读探测器：

1. **L0 共享位运算 IP／SSRF 守卫**：提取 [ip-address-guard.ts](../../../../apps/server/src/kernel/ip-address-guard.ts) 供 [deployment-policy.ts](../../../../apps/server/src/kernel/deployment-policy.ts)、[byok-ssrf-guard.ts](../../../../apps/server/src/infrastructure/agents/byok-ssrf-guard.ts) 与 [integration-endpoint-prober.ts](../../../../apps/server/src/modules/data-governance/infra/integration-endpoint-prober.ts) 共用，按位拦截 IPv4/IPv6 禁段及全部内嵌 IPv4 映射形式（`::ffff:0:0/96`、`64:ff9b::/96`、`2002::/16` 等），并严格以 `isIP === 6` 位运算判定 `fc00::/7` 消除域名误判。
2. **清单契约与 `propose` / `confirm` 分层**：[integration-assessment.ts](../../../../packages/contracts/src/integration-assessment.ts) 强制覆盖全部 11 类端口，以原子文件替换持久化于 `integration-assessment.json` 并校验 `workspaceId`；`read`/`propose`/`probe` 与纯人类限定 `confirm`（列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`）全链路留审计与幂等回执。
3. **只读探测边界**：仅允许已登记白名单的无请求体 `GET`/`HEAD`，优先重放既有回执，逐跳校验重定向与 `DeploymentPolicyGuard`，跨跳共享单一 `timeoutMs` 预算，前置拒绝敏感查询键并在 `sanitizeObservedUrl` 中剥离全部查询串实现零凭据落盘。

衔接关系：衔接[8 项部署策略与加密凭据](2026-12-08-deployment-policy-and-encrypted-credentials.md)、[11 类窄端口契约](2026-12-08-eleven-narrow-ports-contracts-and-protocol-boundary-gate.md)与[propose 模式与术语映射治理](2026-12-08-propose-mode-and-hospital-concept-mapping-workflow.md)，落实[院内集成协议边界与入站可靠性契约](../../proposed/architecture/2026-12-06-hospital-integration-protocol-boundary-and-inbound-reliability.md)的试点接入评估边界。

## Alternatives considered

- **各模块分散维护 IP 正则与前缀判定**：已实测造成 IPv6 映射绕过与 `fc*` 域名误判，已收敛至 L0 共享守卫。
- **保留观测 URL 原始查询串**：重定向与误传易夹带敏感凭据，统一剥离查询串仅留 `origin + pathname`。

## Consequences

- 管理员与智能体可安全协同产出并确认标准化接入评估清单，全部出站策略与只读探测共享一致的位运算 SSRF 防线；配套模板维护于 [integration-assessment.md](../../../guides/integration-assessment.md)。
