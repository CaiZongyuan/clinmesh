# Agent Note: 可选插件迁出（协作画布／远端分发／影像阅片器）、临床科研并入湖仓、可删性与预设默认状态统一

Status: implemented

## Problem

在完成全量模块自装配（见[全量 17 模块自装配、组合层与零订阅事件总线退役、切片重载与操作面收缩](2026-12-08-full-module-self-assembly-and-slice-runtime.md)）后，ClinMesh 的可选扩展边界仍存在四处结构性遗留：

1. **三类非核心可选能力仍静态耦合在核心／业务模块内**：协作画布（`@open-artifact/*`）直接耦合在 `agent-runtime` 及其前端助手／设置页中；远端仓库分发（`/api/data/v1/remotes*`）直接写在 L1 核心 `data-governance` 内；重型影像／病理阅片器（含 `openseadragon`）由 7 处临床与仿真页面静态导入，无法在精简或医院试点部署中彻底剔除。
2. **临床科研空间游离于插件体系之外**：`/research` 科研空间常驻左侧导航轨且静态打包进主应用，未归口至 `lakehouse` 可选插件。
3. **可选插件不可物理删除且缺少缺失错误语义**：[runtime.ts](../../../../apps/server/src/runtime.ts) 与 [app.ts](../../../../apps/server/src/app.ts) 直接 `import type` 与字面量 `import('./modules/<optional>/...')` 引用可选模块，删除任一可选插件目录都会导致 `tsc` 或 `vite build` 失败；且缺少启用未安装插件时的确定性 `PLUGIN_NOT_INSTALLED` 拒绝语义。
4. **`DEFAULT_ENABLED_MODULE_IDS` 与运行时默认种子存在分叉**：[schemas.ts](../../../../apps/server/src/modules/data-governance/domain/schemas.ts) 的 `DEFAULT_ENABLED_MODULE_IDS` 仅含 12 个非可选模块，而 `runtime.ts` 另行拼接了 `drg-cn` / `voice` / `fhir-interop`，且不同预设（`sandbox × full-hospital`、`specialist-lite`、`live` 试点）缺乏统一的 8 插件默认开关真相源。

## Decision

将规范目录扩至 20 个模块（含 8 个可删插件），落地前后端按需动态插件加载与统一预设默认集：

1. **注册 3 个新 `optional` 插件并归口临床科研至 `lakehouse`**：
   - `collaboration-canvas`（L4，`worlds: ['sandbox', 'live']`，`disabledRoutePrefixes: ['/api/open-artifact']`）：从 `agent-runtime` 迁出 Open Artifact 服务、路径监禁工具、`/api/open-artifact/*` 路由与 `@open-artifact/*` 懒加载依赖；通过 `AGENT_RUNTIME_PORT` 的 `attachCollaborationCanvasBridge` 在 `link()` 阶段挂载工具与路由，禁用时返回 `503 MODULE_DISABLED` 并同步隐藏个人智能体画布页签与设置入口。
   - `remote-distribution`（L2，`worlds: ['sandbox', 'live']`，`disabledRoutePrefixes: ['/api/data/v1/remotes']`）：从 `data-governance` 核心迁出 `/api/data/v1/remotes*` 路由与推拉逻辑；本地包管理与 `RemoteDistributionHostSupport` 保留在 `data-governance`，`lakehouse` 与 `agent-mirage` 经 `optionalConsumes: ['remote-distribution']` 消费。
   - `imaging-viewer`（L4，`worlds: ['sandbox', 'live']`，`disabledRoutePrefixes: []`）：后端为无路由、无表、无依赖空壳模块，影像像素块与病理瓦片路由仍归属 `diagnostics`；前端阅片器与 `openseadragon` 迁入 `apps/web/src/plugins/imaging-viewer/`，关闭时门诊／住院页面与连续阅片器仅渲染完整文字报告且不加载阅片依赖。
   - `lakehouse` 合并前端临床科研空间（`apps/web/src/plugins/lakehouse/`，UI 显示「临床科研」，默认关闭）；`agent-mirage` 保持 `experimental: true` 独立实验插件。
2. **前后端按需动态加载、可删性与 `PLUGIN_NOT_INSTALLED`**：
   - 后端引入 [optional-plugin-loader.ts](../../../../apps/server/src/optional-plugin-loader.ts)（基于 `import.meta.glob` 与文件系统回退）与 [optional-plugin-ports.ts](../../../../apps/server/src/optional-plugin-ports.ts) 结构化句柄，消除 `runtime.ts`、`app.ts` 与 `drg-rules-verify.ts` 对 `modules/<optional>/**` 的一切直接导入。当已启用插件目录缺失时，`OptionalModuleLoader` 与 `PUT /api/assembly/v1/profile` fail-closed 拒绝并返回 `PLUGIN_NOT_INSTALLED`（不被 `ModuleHost` 吞并进安全模式回滚）；未启用缺失插件时服务正常启动。
   - 前端引入 [plugin-contracts.ts](../../../../apps/web/src/shell/plugin-contracts.ts) 与 [plugin-registry.tsx](../../../../apps/web/src/shell/plugin-registry.tsx)（基于 `GET /api/his/v1/operations` 的 `bootedModules` 与非 eager `import.meta.glob('../plugins/*/plugin.tsx')` 懒加载插槽），确保核心页面与 `main-*.js` 主包零静态导入插件代码及 `openseadragon` / `@open-artifact/*`。
   - 全部 4 处插件单一外发收口点均已接入部署策略守卫：协作画布写库与导出（`apps/server/src/modules/collaboration-canvas/application/canvas-egress.ts` 及 `PUT /api/assembly/v1/profile` 开启前置校验）、远端推送与拉取（`apps/server/src/modules/remote-distribution/application/remote-distribution-egress.ts`）以及临床科研 CSV 导出（`apps/web/src/plugins/lakehouse/clinical-research-egress.ts`），并在前后端同步返回 `403 DEPLOYMENT_POLICY_DISABLED` 与“已被部署策略关闭”提示。
3. **静态边界门禁与 8 插件预设默认状态统一**：
   - [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 扩展服务端与前端插件边界门禁：禁止任何核心／业务模块、内核与非模块文件静态导入 `apps/server/src/modules/<optional>/**` 或跨插件导入 `@open-artifact/*` / `@clinmesh/agent-mirage` / `@duckdb/*`；禁止 `apps/web/src/shell/**` 与 `apps/web/src/features/**` 导入 `apps/web/src/plugins/**` 或 `openseadragon` / `@open-artifact/*`。
   - [module-catalog.ts](../../../../apps/server/src/kernel/module-catalog.ts) 作为唯一真相源导出 `DEFAULT_ENABLED_MODULE_IDS` 与 `getPresetDefaultEnabledModuleIds`（`data-governance` 直接重导出，消除与启动种子的分叉）：`sandbox × full-hospital` 默认开启 `drg-cn`、`voice`、`fhir-interop`、`imaging-viewer`，关闭 `collaboration-canvas`、`remote-distribution`、`lakehouse`、`agent-mirage`；`specialist-lite` 与全部 `live` 预设默认关闭全部 8 个可选插件。

部分取代关系：部分取代[模块化单体与包加载架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)、[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)与[ModuleHost 三阶段装配](2026-12-08-module-host-three-phase-assembly.md)中的 16 模块／5 插件基线，部分更新[Open Artifact 集成](2026-11-30-open-artifact-harness-integration.md)与[统一数据底座与黄金病例治理](2026-12-01-data-foundation-and-golden-case-governance.md)，承接[模块目录单一真相源](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)、[全量模块自装配](2026-12-08-full-module-self-assembly-and-slice-runtime.md)与[8 项部署策略与加密凭据](2026-12-08-deployment-policy-and-encrypted-credentials.md)，落实[可组合纵向切片](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)的 8 插件边界与预设默认集。

## Alternatives considered

- **仅在运行时按 `enabledModules` 隐藏按钮而保留静态导入**：前端主包仍会打入 `openseadragon` 与 `@open-artifact/harness-kit/embed`，且删除插件目录会导致编译失败，无法满足试点部署物理裁剪要求。
- **把 `imaging-viewer` 后端像素块与病理瓦片路由一并迁出 `diagnostics`**：影像／病理资产摄取、报告签发与受控字节流读取属于诊断内核契约，拆出路由会破坏既有 `diagnostics` 领域聚合与管理员复核预览；将 `imaging-viewer` 设为服务端空壳开关、前端懒加载阅片器插槽，既保住报告与数据完整性又实现前端零冗余加载。
- **使用运行时 `new Function` 或任意路径扫描加载插件**：违背静态可审计白名单原则且不兼容 Vite 生产构建；采用受控字面量 `import.meta.glob` 搭配固定目录名校验兼顾 Vite 打包分块与目录删除后的干净编译。

## Consequences

- 服务端 20 个模块（含 8 个可选插件）与前端 4 个可选插件目录均可按需启用或在物理删除对应目录后继续通过 Vite 构建与启动验证；未安装插件在装配页显示未安装状态并在尝试启用时确定性返回 `PLUGIN_NOT_INSTALLED`。
- `apps/web` 生产主包不再包含 `openseadragon` 与 `@open-artifact/harness-kit/embed` 代码，所有前端插件与 `openseadragon` 均按需切分为独立异步 chunk。
- `DEFAULT_ENABLED_MODULE_IDS`、`data-governance` 装配视图与 `runtime.ts` 默认种子收口为单一真相源，跨预设默认开关状态不再分叉。
