# Agent Note: 预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动

Status: implemented

## Problem

既有 `fhir-interop` 固定暴露全院 27 类资源及搜索目标，未按切片裁剪关闭模块或隐藏 `specialist-lite` 内部存储的 `Task`/`Account`；缺少五套预设的真实启动测试矩阵；启动前校验仍保留 `LIVE_WORLD_NOT_YET_SUPPORTED`，阻断合规初始化后的 `live × specialist-lite` 启动。

## Decision

部分取代[Runtime Assembly Profile v2 与世界锁](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)中的 `LIVE_WORLD_NOT_YET_SUPPORTED` 条款：

1. **五套预设与 FHIR 切片裁剪**：在 [module-ids.ts](../../../../packages/contracts/src/module-ids.ts) 固化五套预设（`full-hospital`、`specialist-lite`、`p-01`、`p-02`、`p-03`）并沿装配上下文透传可选 `preset`；[fhir.ts](../../../../packages/contracts/src/fhir.ts) 与 [capabilities.ts](../../../../apps/server/src/modules/fhir-interop/domain/capabilities.ts) 按切片裁剪开放资源、`CapabilityStatement` 与引用 `searchParam`/`target`（未开放资源返回 `400 not-supported`，`Composition` 仅暴露已签署状态，`specialist-lite` 排除 `Task`/`Account`，`full-hospital` 保留全部 27 类，关闭插件返回 `503 MODULE_DISABLED`）。
2. **放开真实世界启动**：删除 [runtime-assembly.ts](../../../../apps/server/src/kernel/runtime-assembly.ts) 与 [runtime.ts](../../../../apps/server/src/runtime.ts) 中的 `LIVE_WORLD_NOT_YET_SUPPORTED` 分支，补齐开库前只读管理员预检，保留 `WORLD_MODE_MISMATCH`、`LIVE_FULL_HOSPITAL_NOT_ALLOWED`、`LIVE_ADMINISTRATOR_REQUIRED` 与 `LIVE_DEMO_PASSWORD_FORBIDDEN` 零写入拒绝，并消除门诊核心路径对合成机构 ID 的硬编码。
3. **启动矩阵接入 CI**：[w2-18-preset-boot-matrix-and-live-world.test.ts](../../../../apps/server/tests/w2-18-preset-boot-matrix-and-live-world.test.ts)（`pnpm test:preset-matrix`）在独立临时库验证五套预设真实启动、503 守卫、工具投影收缩、FHIR 裁剪、核心冒烟与真实世界八项部署策略全关。

## Alternatives considered

- **仅按启用模块推导 FHIR 白名单**：P-01 与启用 `outpatient` 的 P-03 模块集相同但 FHIR 边界不同，显式可选 `preset` 可保证裁剪确定且兼容。
- **保留全量 `CapabilityStatement` 仅拦截路由**：会宣称未开放资源及无效搜索目标，违背只声明真实能力合同。

## Consequences

- 合规初始化的 `live × specialist-lite` 实例可直接启动，全部越界与未初始化启动保持零写入 fail-closed 拒绝。
- `full-hospital × sandbox` 零回退，`specialist-lite` 的 `Task`/`Account` 仅作内部存储不对外泄露。
