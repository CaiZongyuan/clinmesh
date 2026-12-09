# Agent Note: 诊间拉起非对称验签、防重放与按岗位分流

Status: implemented

## Problem

院内系统诊间拉起 ClinMesh 时，需避免静态对称密钥泄露、票据重放、跨站内嵌安全缺口、误入管理员岗位及非门诊岗位误触发门诊直入接诊。

## Decision

在迁移 [0143_launch-ticket-jti.sql](../../../../apps/server/drizzle/0143_launch-ticket-jti.sql) 与 `identity` 模块落地非对称默认验签、`jti` 防重放与按岗位分流：

1. **非对称默认验签与原子防重放**：直接依赖 `jose`，[launch-ticket-verifier.ts](../../../../apps/server/src/modules/identity/infra/launch-ticket-verifier.ts) 默认仅接受 `RS256`/`ES256`（支持 `kid` 轮换公钥与 JWKS），独立校验 `exp - iat <= 60s`、时钟容差 `<= 5s` 及 `iss`/`aud`；`jti` 原子消费于非权威表 `launch_ticket_jti`（入 `NON_AUTHORITATIVE_STATE_TABLES`），重放返回 `401 LAUNCH_TICKET_REPLAYED`。仅显式开启降级时接受 `HMAC-SHA256`，经 [data-governance/module.ts](../../../../apps/server/src/modules/data-governance/module.ts) 将 `identity.getLaunchSignatureMode()` 实时接入 `/api/assembly/v1/capabilities` 的 `launchSignature`。
2. **传输安全、选岗与分流**：`POST /api/his/v1/launch/context-exchange` 新页签签发 `SameSite=Lax` Cookie，跨站内嵌强制 HTTPS 网关、校验 `frame-ancestors` 白名单并签发 `SameSite=None; Secure; Partitioned` Cookie 与 CSP（同步注入静态 `index.html`）。多岗按意图、科室与病区匹配非管理员岗位（唯一选定、多匹配选岗、零匹配拒、永不进管理员），会话置为选定岗位且 `303` 带岗位编号；仅门诊医生经 [outpatient/module.ts](../../../../apps/server/src/modules/outpatient/module.ts) 接入 `OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT` 触发或复用 `outpatient.case.direct-intake`。

衔接关系：衔接[8 项部署策略与能力矩阵扩展](2026-12-08-deployment-policy-and-encrypted-credentials.md)与[门诊收费门禁策略与直入接诊](2026-12-08-outpatient-payment-gate-policy-and-direct-intake.md)，落实[院内集成协议边界与入站可靠性契约](../../proposed/architecture/2026-12-06-hospital-integration-protocol-boundary-and-inbound-reliability.md)的诊间拉起与显式降级条款。

## Alternatives considered

- **默认接受对称 HMAC 并隐藏降级态**：扩大密钥泄露面且不可观测，已否决。
- **非门诊岗位拉起直建门诊病例**：违背岗位职责隔离，已否决。

## Consequences

- 诊间新页签与跨站内嵌具备可轮换非对称验签、单次防重放、能力矩阵诚实回显与岗位严格分流，且不污染 `canonicalStateHash`。
