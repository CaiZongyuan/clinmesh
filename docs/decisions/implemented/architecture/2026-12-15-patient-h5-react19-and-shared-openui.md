# Agent Note: 患者端 H5 统一 React 19 与三子路径共享 OpenUI

Status: implemented

## Problem

患者端独立入口 `apps/patient-h5` 原先采用 Preact + `@preact/signals`，而临床工作台 `apps/web` 与共享视觉包 `@clinmesh/ui` 使用 React 19 + Tailwind CSS 4。双运行时导致团队长期维护两套 TSX 写法与样式系统，也阻碍患者预问诊与医生临床助手共享声明式 UI 运行时（`@openuidev/react-lang`）。同时，患者端仍须严守零职工路由代码、零 `chart.js` 重图表、零临床写权限以及 `/p/*` 严格 CSP 边界。

## Decision

全仓前端统一为 React 19 + Tailwind CSS 4 + `@clinmesh/ui`，移除 `preact` 与 `@preact/signals`：

1. [患者端 H5](../../../../apps/patient-h5/package.json) 迁移至 React 19（`useSyncExternalStore` + `createRoot`）与 `@clinmesh/ui` 语义设计系统，保持独立 Vite 构建、页面绑定、隐藏清空、`1 MB` gzip 预算与 `/p/*` 严格 CSP。
2. 患者端[边界校验](../../../../scripts/verify/verify-package-boundaries.ts)与[入口模块清单门禁](../../../../scripts/verify/patient-entry.ts)放行 React 19、`@clinmesh/ui`、`lucide-react` 与 `@clinmesh/openui/patient`，继续禁止引入 `apps/web`、职工 HIS 契约、`@clinmesh/core`、`chart.js` 与 `@clinmesh/openui/clinical`。
3. 声明式 OpenUI（`cm-openui-v2`）独立为共享包 `packages/openui`，按三子路径物理隔离：`@clinmesh/openui/validator`（纯 Node/运行时无 React/DOM，供服务端 L2 `outpatient` 与 L4 `agent-runtime` 共同校验）、`@clinmesh/openui/clinical`（医生助手与 `chart.js` 懒加载）与 `@clinmesh/openui/patient`（患者预问诊白名单与纯 JSX `<svg>` 交互控件，零 `chart.js` 且锁定原生 `onAction` 为空操作）。
4. 同期精简历史过度耦合的脆弱启发式校验（如[包依赖边界](../../../../scripts/verify/verify-package-boundaries.ts)中容易误报的动态 SQL 字符串扫描、[UI 一致性检查](../../../../scripts/verify/lint-ui-consistency.ts)中文案黑名单、[生产产物门禁](../../../../scripts/verify/verify-production-artifacts.ts)中的重复子进程调用及默认 `pnpm check` 中的 `perf:ci` 耗时压测），同时严格保留包边界方向、`apps/patient-h5` 零职工隔离、生产产物零开发工具污染、文档与本体硬门禁以及 `hisOperationCatalog` 路由全覆盖测试。

## Alternatives considered

继续在 `apps/patient-h5` 中保留 Preact 或引入 `preact/compat` 包装 `@clinmesh/ui` 与 `@openuidev/react-lang`。该路线会在 React 19 专有特性与 Tailwind 语义组件之间持续产生难以排查的边缘兼容问题，且 `apps/patient-h5` 源码体量小、迁移成本远低于长期维护双运行时。

## Consequences

患者端首屏 gzip 体积较 Preact 略有增加但仍远低于 1 MB 上限；双端共享同一套 React 19、`@clinmesh/ui` Token 与测试工具链（`@testing-library/react`），并为预问诊 9 类受控 OpenUI 控件（`BodyAtlas`、`ChoiceCards`、`TimelinePills`、`ScaleSlider`、`NumberInputCard`、`MedicationCheckCard`、`DocumentUploadCard`、`ConflictResolveCard`、`ConfirmCard`）与医生右栏智能视图奠定统一的声明式 UI 底座。患者端填写人确认同步由右上角下拉菜单迁入开场对话快捷胶囊，仅在代填状态于顶栏保留只读提示标签。
