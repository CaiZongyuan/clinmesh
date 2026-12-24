# Agent Note: 首期演示模式下识别专病包恢复自动、单包更换协议与 403 领域错误映射修复

Status: implemented

## Problem

在首期门诊演示配置（`m1-outpatient`）下，门诊医生停用识别型专病包（`packType: "recognition"`，如 FH 识别专病包）后，出现四处叠加故障导致该包无法恢复或采用，并抛出误导性权限报错：

1. **识别包「停用 → 恢复自动」单程卡死**：初始无绑定记录时，命中触发条件的 `recognition` 包在 `#resolveActivation` 中为 `active`（「只提示」），可与主管理包共存；停用后再点「恢复自动」（`overrideMode: 'auto'`），服务端写入 `status: 'suggested'`，随后 `#resolveActivation` 无差别将 `bindingStatus === 'suggested'` 压灭为 `inactive`，前端 `packPhase` 也优先将其判为「建议采用」，永远无法回到「只提示」。
2. **单包门禁与建议名额未区分 `recognition` 识别包**：`#applyOverrideAndAuditStage` 在 `m1-outpatient` 下把识别包也计入单管理包名额，阻止其与完整管理包（`packType: "full"`）共存采用；`projectOutpatientSelection` 也未将识别包排除出 `forAdvice` 与 `replace` 竞争，存在识别包抢占右栏诊疗建议主包的风险。
3. **`workspace-error.ts` 403 通配死代码**：`getWorkspaceErrorMessage` 与 `getWorkspaceErrorTitle` 在通用 `error.status === 403` 分支即提前返回「当前岗位无权执行此操作 / 请切换到有权限的岗位后重试。」，完全遮蔽了后方的 `DEMO_PROFILE_CAPABILITY_DISABLED`、`PATIENT_CHANNEL_SCOPE_DENIED` 与 `PRACTITIONER_ROLE_REQUIRED`。
4. **`DiseasePackPopover` 未对齐单包 `replace` 协议**：在 `m1-outpatient` 已有已启用完整管理包时，对其他 `suggested` / `exited` 完整管理包仍发送不带 `replace` 的 `overrideMode: 'enabled'`，点击必撞 403；且仅激活 `recognition` 识别包时误按 `activeCount > 0` 隐藏了「＋ 手动启用其他专病包」。

## Decision

- **按 `manifest.packType === 'recognition'` 区分识别提示包与完整管理包（零硬编码包 ID）**：
  - `#resolveActivation` 仅在非「识别包 + `clinician-confirm` 恢复自动」时压灭 `bindingStatus === 'suggested'` 的自动激活，既保留 `PackReview` 异步生成的 `trigger-suggestion` 建议流，又让医生停用识别包后点击「恢复自动」立即回到自动评估（触发命中即恢复「只提示」）。
  - `#applyOverrideAndAuditStage` 在 `m1-outpatient` 下仅限制同一门诊就诊同时 `adopted` 多个完整管理包（`packType !== 'recognition'`）；`projectOutpatientSelection` 与 `advice-cards.tsx` 亦仅让完整管理包参与 `forAdvice` 与 `replace` 槽位。
- **修复前端 403 领域错误映射顺序**：在 `workspace-error.ts` 中将 `DEMO_PROFILE_CAPABILITY_DISABLED`、`PATIENT_CHANNEL_SCOPE_DENIED` 与 `PRACTITIONER_ROLE_REQUIRED` 全部前置至通用 `status === 403` 分支之前，并为 `longitudinal-enrollment-and-multi-pack` 提供清晰本地化引导，不透出原始路径。
- **对齐 `DiseasePackPopover` 单包交互与缓存**：`packPhase` 优先识别激活态 `recognition` 包为「只提示」；`m1-outpatient` 已有已启用完整管理包时，对其他 `suggested` / `exited` 完整管理包均呈现「更换为此包」与更换确认语并携带原子 `replace` 参数，`useToggleDiseasePack` 在替换成功时按版本守卫同步更新被替换包状态与 `outpatientSelection` 缓存；底部「＋ 手动启用其他专病包」改按是否存在已采用完整管理包判定。

## Alternatives considered

- **在 `overrideMode: 'auto'` 时物理删除 `PatientPackBinding` 行**：会破坏主体绑定的单调 `revision` 与审计历史连续性，且与 `disease-pack-runtime-http.test.ts` 中 `overrideMode: 'auto'` 递增修订并保留 `suggested` 记录的契约冲突，故保留写 `status: 'suggested'` 并在 `#resolveActivation` 精确区分 `recognition` + `clinician-confirm`。
- **在 `m1-outpatient` 中禁止识别包与主管理包共存、强制用 `replace` 替换主包**：会让医生为了重新打开一个「只提示」识别线索而被迫停用正在使用的冠心病等完整治疗管理包，不符合临床语义，故豁免 `recognition` 包不占用单管理包名额。

## Consequences

- `m1-outpatient` 下识别型专病包可自由「停用 ↔ 恢复自动 / 本次采用」并与单个完整管理包安全共存，且不会抢占右栏诊疗建议主包；两个完整管理包之间仍受单包门禁严格约束，在弹层与右栏均支持原子「更换」。
- 所有 HTTP `403` 领域错误均命中各自专属本地化文案与标题，不再误报岗位权限不足。
- 关联 GitHub Issue #1103；同步更新[首期门诊演示配置决策](../architecture/2026-12-17-m1-demo-profile-configuration.md)。
