# Agent Note: 门诊 `<fieldset>` 容器查询隔离与 HTTP keep-alive／关停排空

Status: implemented

## Problem

CI 上两条门诊端到端测试偶发失败，分别暴露了两个独立的底层竞态与渲染缺陷：

1. **诊断页「添加诊断」间歇折叠为不可见**：在 `apps/web/e2e/coronary-outpatient-journey.spec.ts` 中，打开「诊断」页签后，`DiagnosisPage`（内含 `@container/order-workspace` 即 `container-type: inline-size`）与懒加载的 `OutpatientClinicalScoresDisclosure`（渲染 `<details>`）作为 `<fieldset>` 的两个直接子节点挂载。当专病包查询结果在同一布局帧更新 `@container/order-workspace` 内部文本且 `<OutpatientClinicalScoresDisclosure>` 向 `<fieldset>` 直接追加 `<details>` 时，Chromium Blink 的 `LayoutFieldset` 与容器查询交错布局会丢弃 `@container/order-workspace` 子项的布局盒，使整个诊断操作区高度折叠为 `0×0`，导致「添加诊断」按钮虽仍在 DOM 中却持续处于不可见状态；同时 `scripts/dev/journey-handoff.ts` 在自动交接末尾无条件点击「待诊」页签，也会与已点击「开始首诊」后的医生工作台形成竞态。
2. **Playwright `page.request` 偶发 `read ECONNRESET` 与 Better Auth 数据库已关闭错误**：`apps/server/tests/browser-server.ts` 与 `apps/server/src/server.ts` 沿用 Node 默认的 `5000 ms` `keepAliveTimeout`（叠加 `1000 ms` 缓冲约 `6 s` 断开空闲连接），而 Playwright `page.request` 的长连接池（`http.Agent({ keepAlive: true })`）不执行 `Keep-Alive: timeout` 主动过期且不重试，导致两次 API 请求间隔恰好落在 6 秒边界时复用正在被服务端关闭的套接字并抛出 `read ECONNRESET`。此外，`startBrowserServer` 的 `close()` / `restart()` / `restartFromProfile()` 未停止接单或等待在途 `runtime.app.fetch` 与响应刷新结束便调用 `closeAllConnections()` 与 `runtime.close()`，使页面残留请求在 Better Auth 访问 SQLite 时报 `TypeError: The database connection is not open`。

## Decision

1. **固定 `<fieldset>` 单一稳定子容器**：在 `apps/web/src/features/outpatient/doctor-case-support.tsx` 提供 `SubmittingFieldset`，始终渲染 `<fieldset className="min-w-0 border-0 p-0" disabled={disabled}><div className="min-w-0">{children}</div></fieldset>`，并在 `apps/web/src/features/outpatient/doctor-case-detail.tsx` 的五个门诊操作页签（诊断、检验、放射检查、病理会诊、处方）统一使用。该稳定内层 `<div>` 确保 `<fieldset>` 的直接子节点列表在挂载后永不变更，既完整保留 `disabled` 向下传播语义，又彻底隔离 Chromium `LayoutFieldset` 与 `container-type: inline-size` 的同帧布局折叠缺陷；同时在 `scripts/dev/journey-handoff.ts` 中仅当目标病例尚未可见且「待诊」页签未选中时才切换「待诊」。
2. **显式配置 HTTP keep-alive 超时并排空在途请求与关停后空闲连接**：
   - `apps/server/tests/browser-server.ts` 将测试 HTTP 服务器的 `keepAliveTimeout` 设为 `180_000 ms`、`headersTimeout` 至少 `185_000 ms`，覆盖单条 E2E 用例最长执行窗口，消除 6 秒空闲断连与 `page.request` 池复用之间的竞态；`apps/server/src/server.ts` 的 `startServer` 保留 `keepAliveTimeout = 65_000 ms`、`headersTimeout >= 66_000 ms`（高于院内常见 Nginx／反向代理默认 60 秒上游空闲超时，避免生产环境同源 5 秒断连竞态）。
   - 针对 Node `http.Server.close()` 仅在调用瞬间执行一次 `closeIdleConnections()`、不会回收“调用 `close()` 时仍在响应或尚未触发 `finish`/`close`、随后转为 idle 的 keep-alive 连接”（导致直接调用 `server.close()` 与 `SIGINT`/`SIGTERM` 关停最多挂起整个 `keepAliveTimeout` 周期）的底层机制，`apps/server/src/server.ts` 为 `startServer` 与 `startMetricsServer` 统一挂载 `attachKeepAliveCloseDrain`：调用 `server.close()` 时立即将所有在途响应标记 `shouldKeepAlive = false`（未发响应头时同步写入 `Connection: close`）并关闭当前空闲连接，且在每条响应 `close` 事件触发且服务已进入关闭态时再次调用 `closeIdleConnections()`，使在途响应完整刷出后连接立即释放，直接 `server.close()`、信号退出与 `createSupervisedRestartController` 优雅关停均不再等待 65 秒。
   - `apps/server/tests/browser-server.ts` 增加 `accepting` 接单开关、按 `runtime.app.fetch` 与 `env.outgoing` 刷出状态追踪的 `inFlight` 集合、有界 `drainInFlight`（同时关闭工作台 SSE 事件流）与幂等 `close()`；`close()`、`restartFromProfile()` 与 `restart()` 均先拒收新请求、关闭空闲连接并等待在途请求与响应刷出排空后，再调用 `runtime.close()` 关闭 SQLite。

## Alternatives considered

- 在测试中增加重跑、重试次数、放宽等待超时或删减可见性断言：仅掩盖根因，无法消除真实浏览器中的布局折叠与服务端连接竞态，未采用。
- 直接删除 `DoctorOrderWorkspace` 的 `@container/order-workspace` 容器查询或移除 `<fieldset disabled>`：会破坏宽屏双栏响应式布局或提交中禁用全部表单控件的语义；引入内层稳定 `<div>` 零视觉副作用且保留全部既有行为。
- 在 `page.request` 调用处外包客户端重试或禁用 keep-alive：只规避单点测试请求，无法解决服务端默认 5 秒 keep-alive 与关停未排空 SQLite 的系统性问题。
- 仅回退 `startServer` 的 65 秒 `keepAliveTimeout` 至 Node 默认 5 秒而不修关停回收：即便在默认 5 秒下，直接调用 `server.close()`（如 `node-runtime.test.ts` 与生产信号退出）仍会因回环／在途响应竞态白白挂起 5 秒；修复 `attachKeepAliveCloseDrain` 后两条关停路径均在毫秒级收口，同时保留生产 65 秒长连接抗反向代理竞态收益。

## Consequences

- `SubmittingFieldset` 内的 `<div className="min-w-0">` 是防御 Chromium `LayoutFieldset` 容器查询布局缺陷的架构不变量，不得作为“多余包裹层”简化删除；单元测试 `apps/web/src/features/outpatient/doctor-order-workspace.test.tsx` 与真实 Chromium 回归测试 `apps/web/e2e/coronary-outpatient-journey.spec.ts` 共同守卫该不变量。
- `apps/server/tests/browser-server.test.ts` 守卫 `startServer` 与 `startBrowserServer` 的 keep-alive 超时下限、`startServer` 在响应头发送前后直接 `server.close()` 完整返回响应并及时关闭、跨 6 秒边界的长连接复用以及关停排空期间零 `The database connection is not open` 报错；`browser-server.ts` 关停时最长等待 5 秒排空在途请求，确保测试结束既不提前关闭 SQLite 也不无限阻塞。
