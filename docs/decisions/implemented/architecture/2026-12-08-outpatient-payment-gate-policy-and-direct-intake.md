# Agent Note: 门诊收费门禁策略、门诊直入接诊与完诊扩展点解耦

Status: implemented

## Problem

在进院试点与专科轻切面（`specialist-lite`）部署场景下，原有门诊、医技与药房流程存在强耦合硬锁：挂号、处方签发、检查检验开立与医院医疗服务开立强制依赖本地收费模块与预付费收款；患者仅能经挂号员与分诊护士流程进入门诊队列，缺少免挂号费直入接诊入口；完诊门禁直接硬编码查询本院处方与报告表，导致关闭收费或药房模块后无法完成单点门诊接诊闭环。

## Decision

衔接[可选模块解耦与跨模块写守卫](2026-12-08-optional-module-decoupling-and-fhir-write-guard.md)与[11 类窄端口契约与协议边界门禁](2026-12-08-eleven-narrow-ports-contracts-and-protocol-boundary-gate.md)，在装配策略、医技门禁、门诊直入与完诊扩展点四个层面完成解耦：

1. **收费门禁策略与专科轻切面短路**：
   - 运行装配配置（`RuntimeAssemblyProfile`）通过 `resolveEffectivePaymentGatePolicy` 计算生效收费门禁策略（`required` / `external` / `waived`），其中 `specialist-lite` 强制解析为 `external` 或 `waived`，`hasBuiltInLocalPaymentState` 仅在 `billing` 启用且生效策略为 `required` 时为真。
   - [outpatient_investigation_billing](../../../../apps/server/drizzle/0140_outpatient-intake-and-payment-policies.sql) 扩展 `payment_policy` 约束覆盖 `prepaid-v1`、`external-v1`、`waived-v1` 与 `legacy-unbilled`，并在 `billing` 关闭或非 `required` 模式下禁止门诊挂号、处方、独立检查检验与 `orderHospitalService` 创建 `ChargeItem`；[diagnostics-payment-gate.ts](../../../../apps/server/src/modules/diagnostics/application/diagnostics-payment-gate.ts) 在 `capabilityScope === 'specialist-lite'` 或 `effectivePaymentGatePolicy === 'waived'` 时同步与异步路径均直接短路放行，绝不调用外部 `PAYMENT_GATE_POLICY_PORT`，且路由层在已提交幂等回执命中时跳过外部异步门禁直接交由 `CommandExecutor` 原样重放。
2. **门诊直入接诊与严格主体边界**：
   - 新增 `registration.intake_source`（`registrar` / `direct-intake` / `external-sync` / `return-window`）与 `outpatient.case.direct-intake` 目录操作，由 [outpatient-registration-service.ts](../../../../apps/server/src/modules/outpatient/application/outpatient-registration-service.ts) 在单事务内创建免挂号费挂号、`Encounter`、`Account`、初始任务、责任医生任务、内核 `clinical_request_context` 与初始问诊记录，直接进入 `awaiting-doctor` 或 `first-visit` 状态。
   - `outpatient.case.direct-intake` 声明 `identities: ['human', 'system']` 并列入 [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 的 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，彻底禁止任何外部 Agent Grant（含 `sandbox evaluation`）与内置临床助手工具调用，同时保留授权人类门诊医生与受控系统主体的调用能力；人类医生仅可为本人岗位创建直入病例，指定他人 `targetPractitionerRoleId` 或提交 `intakeSource: 'external-sync'` 均以 `403 ROLE_NOT_ALLOWED` 拒绝。
   - 同步扩充 [outpatient-rules.ts](../../../../apps/server/src/modules/outpatient/domain/outpatient-rules.ts) 状态机迁移表，允许非预付费直通路径 `first-visit -> awaiting-lis`、`first-visit -> awaiting-dispense` 与 `revisit-draft -> awaiting-dispense`。
3. **完诊用药结论与报告闭环扩展点**：
   - 在 [outpatient/ports.ts](../../../../apps/server/src/modules/outpatient/ports.ts) 定义 `OUTPATIENT_MEDICATION_CONCLUSION_PORT`、`OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT`、`OUTPATIENT_REPORT_CLOSURE_PORT` 与 `OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT`，由内置提供方覆盖本院处方／无需用药与报告已出已阅，关闭药房或医技模块时不阻断完诊，并为外部签批临床指令与在途检查闭环任务提供稳定端口注入点。

## Alternatives considered

- **在收费模块禁用时保留空壳 `ChargeItem` 与 0 元收费表记录**：会继续向 `charge_record` 与 FHIR `ChargeItem` 写入无意义财务对象，违背“不启用收费模块绝不伪造本院缴费状态”的边界原则，且在 `specialist-lite` 下误导前端与审计。
- **允许 `sandbox evaluation` Agent Grant 调用 `outpatient.case.direct-intake`**：门诊直入接诊直接分配门诊号并开启新就诊病例，若放行给 Agent Grant 或允许人类医生代他人指定 `targetPractitionerRoleId`，容易绕过责任归属边界；将其纳入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 并动态同步到 [agent-capabilities.ts](../../../../packages/contracts/src/agent-capabilities.ts) 硬黑名单可避免权限漂移。

## Consequences

- 医院试点可按装配预设灵活组合全院预付费（`full-hospital` + `required`）、外部收费把关（`external`）、免收（`waived`）或专科轻切面（`specialist-lite`），无收费或无药房模块时门诊主闭环完整可用。
- `orderHospitalServiceResponseSchema` 与 `completeHospitalServiceResponseSchema` 的 `chargeItemId` 保持可选兼容，既有已持久化回执与全院预付费测试行为不变。
