# Agent Note: 门诊收费门禁策略、门诊直入接诊与完诊扩展点解耦

Status: implemented

## Problem

专科轻切面（`specialist-lite`）与进院试点场景下，原有门诊、医技与药房流程强绑定本地预付费收费模块与挂号分诊前置入口，导致关闭收费或药房模块后无法完成单点门诊接诊与完诊闭环。

## Decision

落地范围正交收费门禁策略、`outpatient.case.direct-intake` 直入接诊及完诊与收费／药房的反向解耦：

1. **收费门禁策略与轻切面短路**：由 `RuntimeAssemblyProfile` 计算生效策略（`required` / `external` / `waived`），`specialist-lite` 强制收敛为 `external` 或 `waived`，仅全院且 `billing` 启用与 `required` 下写入本地收费表与 `ChargeItem`；[diagnostics-payment-gate.ts](../../../../apps/server/src/modules/diagnostics/application/diagnostics-payment-gate.ts) 在 `specialist-lite` 或 `waived` 下直接短路放行，不查外部收费门禁端口；迁移 [0140_outpatient-intake-and-payment-policies.sql](../../../../apps/server/drizzle/0140_outpatient-intake-and-payment-policies.sql) 扩展 `registration.intake_source` 与 `outpatient_investigation_billing.payment_policy`。
2. **门诊直入接诊与主体隔离**：新增 `outpatient.case.direct-intake`（`identities: ['human', 'system']`），单事务创建免挂号费就诊上下文并直达 `awaiting-doctor` 或 `first-visit`；该操作列入 [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 的 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 彻底阻断 Agent Grant 与内置助手，且人类医生不可代他人指定 `targetPractitionerRoleId`。
3. **完诊与收费反向解耦**：收费确认改以同事务钩子通知门诊与药房，[outpatient/ports.ts](../../../../apps/server/src/modules/outpatient/ports.ts) 定义用药结论与报告闭环扩展端口，关闭药房或医技模块时不阻断完诊。

部分取代关系：部分取代[模块化单体与包加载架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)中门诊与收费／药房耦合边界的表述，衔接[系统主体原语与报告更正](2026-12-08-system-principals-and-admin-report-correction.md)、[可选模块解耦与写守卫](2026-12-08-optional-module-decoupling-and-fhir-write-guard.md)、[11 类窄端口契约](2026-12-08-eleven-narrow-ports-contracts-and-protocol-boundary-gate.md)与[诊间拉起非对称验签](2026-12-08-clinician-sso-launch-and-asymmetric-ticket-verification.md)，落实[可组合纵向切片](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)的“所有权骨架合法写入”与收费门禁条款。

## Alternatives considered

- **在关收费时写 0 元空壳 `ChargeItem`**：会伪造本地财务状态并破坏模块边界，已否决。
- **放行 `sandbox evaluation` Agent Grant 调用直入接诊**：容易绕过门诊主诊责任归属边界，已纳入纯人类禁 Agent Grant 清单。

## Consequences

- 无收费或无药房切片可独立跑通门诊直入、检查开立与完诊闭环；全院预付费模式与既有回执保持完全兼容。
