# Agent Note: 首期门诊演示配置（`demoProfile`）以 `sandbox × full-hospital` 之上的独立维度统一收口

Status: implemented

## Problem

里程碑一的门诊演示路径运行在 `sandbox × full-hospital` 之上（从黄金案例进入门诊全流程），但其中 7 项非首期能力（照护计划、随访工作项与运营台、随访护士岗、患者随访与结果页、长期入组与多包同时启用、病理会诊、住院岗位与住院流程）在演示中需要统一关闭，且服务端写入口必须返回明确领域错误而非仅隐藏前端按钮。同时，同一模块内存在需要保留与需要关闭的能力交错：`longitudinal-care` 需保留检查结果闭环核心而关闭照护计划／随访工作项／患者结果与随访页，`diagnostics` 需保留检验／放射／功能检查而关闭病理会诊，`clinical-evidence` 需保留四态事实、外部资料与单包评估而关闭长期入组与多包并行。此外，既有测试与完整医院配置须继续保持全能力可用，不能通过删除后端实现或放宽断言来适配演示模式。

## Decision

1. **在 `sandbox × full-hospital` 之上引入独立配置维度 `demoProfile`**：
   - 在 `@clinmesh/contracts/runtime-assembly` 定义 `demoProfileIdSchema = z.enum(['full-hospital', 'm1-outpatient'])`、7 项能力键 `DEMO_PROFILE_CAPABILITY_KEYS`、映射表 `DEMO_PROFILE_DISABLED_CAPABILITIES`、稳定错误码 `DEMO_PROFILE_ERROR_CODE = 'DEMO_PROFILE_CAPABILITY_DISABLED'` 及统一判定函数 `isDemoProfileCapabilityDisabled` / `isDemoProfileNoiseReductionEnabled`。
   - `RuntimeAssemblyProfileV2` 新增可选 `demoProfile` 字段（仅允许在 `worldMode === 'sandbox' && capabilityScope === 'full-hospital'` 下设为 `'m1-outpatient'`，越界在配置解析、Schema 与启动期均直接拒绝）；同时支持环境变量 `CLINMESH_DEMO_PROFILE` 覆盖，优先级为 `CLINMESH_DEMO_PROFILE`（或运行时显式 `options.demoProfile`）> `runtime-assembly.json` 的 `demoProfile` > 默认值。
   - 本地沙箱源码开发启动（`readServerStartupConfig`，即 `pnpm dev:server` 等演示入口）在未显式指定时默认启用 `'m1-outpatient'`；直接调用 `readServerConfig`、`createClinMeshRuntime`、测试夹具 `createTestClinMeshRuntime` 与 E2E `startBrowserServer` 默认显式为 `'full-hospital'`，使既有后端与端到端测试无需弱化断言即可在完整医院配置下照常运行，同时允许双配置回归显式传入 `'m1-outpatient'` 与 `'full-hospital'` 逐项对照。
   - `SessionContext` 新增可选 `demoProfile` 字段并随 `/api/auth/context` 透传前端，作为前后端同一真相源。

2. **一处配置统一收口 7 项能力（路由、岗位卡、命令面板、患者端页面与服务端写入口）**：
   - 服务端通过中央中间件 `createDemoProfileGuardMiddleware` 拦截静态路径写入口（`/api/his/v1/longitudinal/work-items/*`、`/api/his/v1/patients/:id/disease-pack-bindings/{confirm,exit,adopt,disable}`、病理申请写入口、`/api/his/v1/inpatient/*`、`start-inpatient-visit`、`opt-out`）以及 `/api/patient-channel/followup*` 与 `/api/patient-channel/results*`，统一返回 `403 DEMO_PROFILE_CAPABILITY_DISABLED`（携带 `details: { demoProfile, capability }`）；载荷敏感入口（`POST /api/auth/role`、患者通道入口签发 `scopeKind: 'followup' | 'result'`、`clinical-changesets` 的 `inpatient` / `care-plan` / `patient` / `pathology`、以及已有激活完整管理包时的多包并行 `toggle`——`packType === 'recognition'` 识别提示包可与单个完整管理包共存，见[识别专病包恢复与 403 错误映射修复](../bug-fix/2026-12-23-disease-pack-recognition-restore-and-403-mapping.md)）在所属路由复用同一 `DemoProfileCapabilityError`。`mountPatientAssets` 在关闭 `patient-followup-and-results` 时对 `/p/followup` 与 `/p/results` 返回 `404`，同时保留 `/p/previsit` 与 `previsit` 入口签发。
   - 前端将 `session.demoProfile` 接入 `module-availability.ts`、`routes.ts`、`web-app.tsx`、`workspace-shell.tsx`（岗位卡切换）、`command-palette-content.tsx`（隐藏“前往随访运营台”与“住院”关键词）、`workspace-mode.tsx` / `role-workspaces.tsx`（关闭挂号／收费／药房的门诊-住院双态切换）、`staff-accounts-settings-page.tsx`（岗位下拉）、`doctor-case-controller.tsx`（将 T01 局部降噪开关 `demoPresetNoiseReduction` 默认接到 `isDemoProfileNoiseReductionEnabled(session.demoProfile)` 并门控照护计划与住院转介）、`doctor-case-detail.tsx`（隐藏病理会诊页签）、`closure-approval-editor.tsx`（隐藏患者结果入口签发）与 `disease-pack-popover.tsx`（隐藏长期入组管理与多包并行启用，保留单包选择）。

3. **同步清理旧三选一分支与随访误导文案**：
   - 删除已被 `FloatingConsultationWidget` 顶栏双态切换（`AI 患者` / `真人面对面`）替代的孤立组件 `ConsultationParticipation` 及 `ConsultationPage` 的 `hideParticipationBar` 分支。
   - 将患者端随访说明中的“ClinMesh AI 随访助手”改为如实描述规则收集加医护人工复核的“ClinMesh 院后随访登记”，保留底层契约字段 `aiDisclosure` 兼容。

## Alternatives considered

- **新增独立的装配预设（如 `m1-demo` preset）**：会在 `ASSEMBLY_PRESET_IDS`、`capabilityScope`、权限与启动矩阵中复制大量与 `full-hospital` 重叠的预设分支，且无法用模块级开关区分同一模块内“保留检查闭环核心 vs 关闭照护计划／随访”“保留检验放射功能检查 vs 关闭病理会诊”“保留单包评估 vs 关闭长期入组与多包”的细粒度边界。
- **直接停用 `longitudinal-care`、`inpatient` 等模块**：停用 `longitudinal-care` 会连带关闭首期必需的检查结果闭环核心；停用 `diagnostics` 或 `clinical-evidence` 则会破坏检验／放射／功能检查、四态事实、外部资料与单包能力。
- **仅在前端隐藏入口而不守卫服务端写入口**：会导致直接 HTTP 请求、命令行或智能体调用绕过首期演示边界，违背前后端同一真相源与明确领域错误要求。

## Consequences

- `m1-outpatient` 与 `full-hospital` 共用同一套后端代码与数据库结构，仅由 `demoProfile` 单一配置切换，无需分叉分支或删减既有能力。
- 后续扩展演示配置或切换回完整医院配置时，只需调整 `CLINMESH_DEMO_PROFILE` 或 `runtime-assembly.json` 的 `demoProfile`（变更需要重启进程，已纳入 `diffAssemblyChanges.requiresRestart`）。
- 服务端与 Playwright 均已覆盖双配置真实入口回归；如未来新增写入口落入上述 7 项能力，须同步登记到 `demo-profile-guard.ts` 或对应路由的 `assertDemoProfileCapabilityAllowed`。
