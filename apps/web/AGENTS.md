# AGENTS.md — Web

补充根 [AGENTS.md](../../AGENTS.md)，适用于 `apps/web/`（基于 React 19.2、Vite、`@ui-sdk/react` 与 `@clinmesh/ui` 的多空间临床工作台）。

- **组件一致性与受控出口**：所有可复用按钮、表单选择、输入与弹层统一复用 `@clinmesh/ui/components/*` 原语，严禁在 `.tsx` 中使用裸 `<button>`、`<select>`、`<input>`、`<textarea>`；`apps/web/src` 仅允许直接导入 `@ui-sdk/react/agent`，`@ui-sdk/react/history` 与 `@ui-sdk/react/observe` 等辅助能力必须经 `@clinmesh/ui/lib/ui-sdk-bridge` 受控出口转发，并通过 `pnpm lint:ui-consistency` 门禁检查。
- **懒加载与样式入口**：依赖浏览器 DOM 的重型阅片器（如 OpenSeadragon）按展开懒加载（`React.lazy`），避免 Node 纯函数测试导入工作台时触发 `document is not defined`。应用全局样式与主题引擎统一由 `src/main.tsx` 加载，保持首屏主题防 FOUC 与 `?theme=default` 安全模式可用。
- **临床助手与实时语音边界**：前端动态 BYOK 密钥仅随当次请求 Header 发送且不落库，Park+Signal 高危确认卡片必须展示完整中文操作摘要且禁止绕过；实时语音条（`src/app/voice/`）优先接入服务端百炼 Paraformer/Sambert 代理并在无服务端凭证或断连时自动降级 Web Speech，同时保障全局快捷键不抢占输入框与下拉控件焦点。
- **私稿与持久写意图恢复**：`sessionStorage` 业务私稿允许暂存未合法输入并在存储异常后停止同步重试；`signOut` 的存储异常不得阻断界面卸载与缓存清理。多个组件共用 `useInpatientWriteIntent` 时，成功回调与通知须先校验 `command.operation` 与目标 `admissionId` 再解析回执。
- **文案与多层测试同步**：精简可见文案或调整表单交互时，同步更新组件单测、可见文案契约单测与 Playwright 端到端断言；Playwright 统一从仓库根运行（`--project=web` / `--project=contracts`），修改 `e2e/` 后补跑 `pnpm exec tsc --noEmit -p tsconfig.browser.json`。
