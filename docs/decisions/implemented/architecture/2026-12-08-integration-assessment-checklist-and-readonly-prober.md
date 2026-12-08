# Agent Note: 院内接入评估清单、只读接口探测与共享 IP SSRF 守卫

Status: implemented

## Problem

试点部署前需要以机器可读契约逐项核对 11 个窄能力端口的可接入等级、补拉能力、延迟负载、时钟同步与外围协议适配边界，并允许管理员与授权智能体发起严格只读接口连通性探测辅助填写草稿；若直接暴露任意 URL 探测或采用字符串前缀判定私网／禁段地址，则可能引发 SSRF（云元数据、IPv6 内嵌 IPv4 绕过）、`fc*`/`fd*` 外部域名误判院内网、敏感查询参数落盘泄漏或跨重定向超时放大。

## Decision

衔接[8 项部署策略与服务端加密凭据存储](2026-12-08-deployment-policy-and-encrypted-credentials.md)与[Propose 模式与院内术语映射治理](2026-12-08-propose-mode-and-hospital-concept-mapping-workflow.md)，在共享契约、L0 内核与数据治理模块落地完整评估与探测边界：

1. **统一共享的位运算 IP 与 SSRF 守卫（L0 内核）**：
   - 提取纯内核模块 [ip-address-guard.ts](../../../../apps/server/src/kernel/ip-address-guard.ts)，集中实现 `parseIpv4ToUint32`、`parseIpv6ToBigInt`、`extractEmbeddedIpv4FromIpv6`、`isAlwaysForbiddenIp`、`isPrivateOrNonPublicIp`、`isRfc1918OrUlaPrivateIp` 与 `createPrivateHostAllowlistMatcher`，供 [deployment-policy.ts](../../../../apps/server/src/kernel/deployment-policy.ts)、[byok-ssrf-guard.ts](../../../../apps/server/src/infrastructure/agents/byok-ssrf-guard.ts) 与 [integration-endpoint-prober.ts](../../../../apps/server/src/modules/data-governance/infra/integration-endpoint-prober.ts) 共同复用，消除重复实现与内核反向依赖。
   - `isAlwaysForbiddenIp` 通过精确位运算拦截 IPv4 禁段（`0.0.0.0/8`、`100.64.0.0/10`、`169.254.0.0/16`、`224.0.0.0/4`、`240.0.0.0/4`）、IPv6 禁段（`::/128`、`fe80::/10`、`fec0::/10`、`ff00::/8`，不误伤 `fe8::1`）及全部内嵌 IPv4 形式（`::ffff:0:0/96` 含十六进制 `[::ffff:a9fe:a9fe]`、`::ffff:0:0:0/96`、`::0:0/96`、`64:ff9b::/96`、`2002::/16`、`64:ff9b:1::/48`）；`isRfc1918OrUlaPrivateIp` 仅对真实 IPv4 RFC1918 与 `isIP === 6` 的 `fc00::/7` 返回真，彻底杜绝 `fc.evil.com` 等公网域名被误判为院内地址。
   - `parseIntegrationProbeEndpointsEnv` 在解析 `CLINMESH_INTEGRATION_PROBE_ENDPOINTS` 时同步拒绝禁址与元数据主机，且院内私网域名（非 IP 字面量）须同步登记于 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 以通过 DNS 重绑定校验与部署策略院内网判定。
2. **机器可读评估清单与 `propose` / `confirm` 分层治理**：
   - 在 [integration-assessment.ts](../../../../packages/contracts/src/integration-assessment.ts) 发布覆盖全部 11 个端口与时钟／签名／适配维度的 Zod 契约，以原子文件替换持久化于运行数据目录的 `integration-assessment.json`（与 `runtime-assembly.json` 同目录），并在 [data-governance-service.ts](../../../../apps/server/src/modules/data-governance/application/data-governance-service.ts) 中强制核对 `existing.workspaceId === actor.workspaceId` 与统一的落盘失败补偿辅助。
   - 暴露 4 项目录操作：`admin.integration-assessment.read`、`admin.integration-assessment.propose`（`mode: 'propose'`，人类管理员与 `assist` 智能体仅改草稿）、`admin.integration-assessment.probe`（`mode: 'propose'`，优先重放既有幂等回执再执行预检与只读探测）及 `admin.integration-assessment.confirm`（列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，仅人类管理员按 `expectedDraftRevision` 正式确认，严禁任何 Agent Grant 下发或调用）。
3. **严格只读接口探测、敏感参数拦截与总超时预算**：
   - [integration-endpoint-prober.ts](../../../../apps/server/src/modules/data-governance/infra/integration-endpoint-prober.ts) 仅接受已登记白名单端点的无请求体 `GET` / `HEAD` 请求，在 `resolveAndAuthorizeTarget` 中对显式 URL 查询串与 `readOnlyQuery` 执行同等严格的 `SENSITIVE_QUERY_KEY_PATTERN`、参数名／长度与数量上限校验，并逐跳校验重定向目标、DNS 解析结果与 `DeploymentPolicyGuard`。
   - `sanitizeObservedUrl` 剥离全部查询串（`clean.search = ''`），确保入参 query 与 3xx `Location` 重定向中的任何敏感参数均不进入 `integration-assessment.json`、命令回执与 HTTP 响应；`probe()` 在入口计算统一总截止时间并跨全部重定向跳共享同一个 `timeoutMs` 预算。

## Alternatives considered

- **各模块独立维护 IPv4/IPv6 正则与前缀判断**：已实际导致 `integration-endpoint-prober.ts` 漏判十六进制映射地址与 NAT64/6to4、以及 `deployment-policy.ts` 误把 `fc*`/`fd*` 域名当成 ULA；收口为 L0 内核唯一位运算守卫模块可彻底消除此类安全漂移。
- **在探测结果中保留原始查询串便于人工排查**：3xx 重定向与误传 URL 极易夹带 `token`、`api_key` 或签名串，持久化后将污染草稿与命令回执；仅保留 `origin + pathname` 并前置拒绝敏感参数名可守住零凭据落盘边界。

## Consequences

- 院内部署团队与辅助智能体可在零写副作用、零凭据泄漏与零 SSRF 逃逸的前提下协同产出并确认标准化接入评估清单，同时支持单管理员人类确认试点流程。
- 全部 BYOK 出站、部署策略判定与只读接口探测共享同一套位运算 IPv4/IPv6 守卫语义，并由单元测试锁定各类映射地址、域名伪装、敏感查询串与多跳总超时预算边界。
