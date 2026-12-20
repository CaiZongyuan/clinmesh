# Agent Note: 预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动

Status: implemented

## Problem

既有 `fhir-interop` 固定暴露全院 27 类资源及搜索目标，未按切片裁剪关闭模块或隐藏 `specialist-lite` 内部存储的 `Task`/`Account`；缺少五套预设的真实启动测试矩阵；启动前校验仍保留 `LIVE_WORLD_NOT_YET_SUPPORTED`，阻断合规初始化后的 `live × specialist-lite` 启动。

## Decision

固化五套启动预设与 FHIR 切片裁剪，移除 `LIVE_WORLD_NOT_YET_SUPPORTED` 开放合规真实世界启动：

1. **五套预设与 FHIR 切片裁剪**：在 [module-ids.ts](../../../../packages/contracts/src/module-ids.ts) 固化五套预设（`full-hospital`、`specialist-lite`、`p-01`、`p-02`、`p-03`）并沿装配上下文透传可选 `preset`；[fhir.ts](../../../../packages/contracts/src/fhir.ts) 与 [capabilities.ts](../../../../apps/server/src/modules/fhir-interop/domain/capabilities.ts) 按切片裁剪开放资源、`CapabilityStatement` 与引用 `searchParam`/`target`（未开放资源返回 `400 not-supported`，`Composition` 仅暴露已签署状态 `final`/`amended`，`specialist-lite` 排除 `Task`/`Account`，`full-hospital` 保留全部 27 类，P-01 为 10 类、P-02 为 6 类、P-03 不含门诊为 6 类／含门诊为 12 类，关闭插件返回 `503 MODULE_DISABLED`）。
2. **放开真实世界启动**：删除 [runtime-assembly.ts](../../../../apps/server/src/kernel/runtime-assembly.ts) 与 [runtime.ts](../../../../apps/server/src/runtime.ts) 中的 `LIVE_WORLD_NOT_YET_SUPPORTED` 分支，生产主入口 [index.ts](../../../../apps/server/src/index.ts) 改经 `createClinMeshServerRuntime` 直接按持久化 `runtime-assembly.json` 启动全院、轻切面或 `live` 预设，补齐开库前只读管理员预检，保留 `WORLD_MODE_MISMATCH`、`LIVE_FULL_HOSPITAL_NOT_ALLOWED`、`LIVE_ADMINISTRATOR_REQUIRED` 与 `LIVE_DEMO_PASSWORD_FORBIDDEN` 零写入拒绝，并消除门诊核心路径对合成机构 ID 的硬编码。
3. **启动矩阵接入 CI**：[w2-18-preset-boot-matrix-and-live-world.test.ts](../../../../apps/server/tests/w2-18-preset-boot-matrix-and-live-world.test.ts)（`pnpm test:preset-matrix`）在独立临时库验证五套预设真实启动、503 守卫、工具投影收缩、FHIR 裁剪、核心冒烟与真实世界八项部署策略全关。

部分取代关系：部分取代[模块化单体与包加载架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)中领域模块常驻锁定条款，以及[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)与[Profile v2 与世界锁](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)的 `LIVE_WORLD_NOT_YET_SUPPORTED` 条款；衔接[全量模块自装配](2026-12-08-full-module-self-assembly-and-slice-runtime.md)、[可选插件迁出](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)与[真实世界空库初始化](2026-12-08-live-world-empty-init-and-staff-activation.md)，落实[可组合纵向切片](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)与[live 单节点运行基线](../../proposed/architecture/2026-12-06-live-single-node-operations-and-on-prem-ai.md)的预设启动与真实世界开放条款。

## Alternatives considered

- **仅按启用模块推导 FHIR 白名单**：P-01 与启用 `outpatient` 的 P-03 模块集相同但 FHIR 边界不同，显式可选 `preset` 可保证裁剪确定且兼容。
- **保留全量 `CapabilityStatement` 仅拦截路由**：会宣称未开放资源及无效搜索目标，违背只声明真实能力合同。

## Consequences

- 合规初始化的 `live × specialist-lite` 实例可直接启动，全部越界与未初始化启动保持零写入 fail-closed 拒绝。
- `full-hospital × sandbox` 零回退，`specialist-lite` 的 `Task`/`Account` 仅作内部存储不对外泄露。
