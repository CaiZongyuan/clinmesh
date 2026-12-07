# AGENTS.md — Web

补充根 [AGENTS.md](../../AGENTS.md)，适用于 `apps/web/`。

- **Wave 2 功能模块边界**：源码收敛为共享 `src/shell/` 与 14 个按后端垂域对齐的 `src/features/*`（`outpatient`、`inpatient`、`diagnostics`、`pharmacy`、`billing-drg`、`cds`、`simulation`、`assistant`、`voice`、`settings`、`data-governance`、`data-studio`、`research`、`applications`），严禁恢复已退役的平铺 `src/app/`，由 `pnpm verify:boundaries` 门禁强制守卫；设置中心 `modulesAndPacks`、`artifactRemotes`、`searchSources` 与 `remindersAndBriefs` 必须遵守诚实开关契约（`core`/`domain` 锁定 ON，仅已接入 `ModuleHost` 的 `optional` 模块可切换）、密钥字段 `data-agent-secret` 标注与离仓推送 fail-closed 可见性守卫。
- **组件一致性与受控出口**：所有可复用按钮、表单选择、输入与弹层统一复用 `@clinmesh/ui/components/*` 原语，严禁在 `.tsx` 中使用裸 `<button>`、`<select>`、`<input>`、`<textarea>`；`apps/web/src` 仅允许直接导入 `@ui-sdk/react/agent`，`@ui-sdk/react/history` 与 `@ui-sdk/react/observe` 等辅助能力必须经 `@clinmesh/ui/lib/ui-sdk-bridge` 受控出口转发，并通过 `pnpm lint:ui-consistency` 门禁检查。
- **懒加载与 SSR/文档复用安全**：依赖浏览器 DOM 的重型阅片器（如 OpenSeadragon）按展开懒加载（`React.lazy`），避免 Node 纯函数测试或文档站静态生成导入组件时触发 `document is not defined`。通过 `apps/web/package.json` 暴露给 `@clinmesh/docs` 复用的门诊业务展示组件（`outpatient-completion-checklist`、`outpatient-order-gate`、`outpatient-patient-summary`）必须保持纯展示、零真实网络请求、与生产页面共用同一份源码。应用全局样式统一由 `src/main.tsx` 加载。
- **私稿与持久写意图恢复**：`sessionStorage` 业务私稿允许暂存未合法输入并在存储异常后停止同步重试；`signOut` 的存储异常不得阻断界面卸载与缓存清理。多个组件共用 `useInpatientWriteIntent` 时，成功回调与通知须先校验 `command.operation` 与目标 `admissionId` 再解析回执。
- **文案与多层测试同步**：精简可见文案或将单项弹窗改为连续录入 composer 时，同步更新组件单测、可见文案契约单测、浏览器端到端旅程及对应关闭/计数断言；Playwright 统一从仓库根运行（`--project=web` / `--project=contracts`），修改 `e2e/` 后补跑 `pnpm exec tsc --noEmit -p tsconfig.browser.json`。
