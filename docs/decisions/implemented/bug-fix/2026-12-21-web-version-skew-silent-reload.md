# Agent Note: 服务升级后前端版本对齐与静默重载

Status: implemented

## Problem

服务端随新版 Web 产物重启后，浏览器里已经打开的页面仍运行内存中的旧前端代码。若新服务端返回的响应包含新增字段，旧前端的严格 Zod schema 会拒绝解析（例如外院原件新增 `identity` 字段后触发 `unrecognized_keys`，外院资料窗口显示无法核对身份或原件）。

既有的[工作台旧模块恢复与异常上报](2026-12-20-workspace-chunk-recovery.md)仅在按需加载的旧代码块返回 `404` 或 `410` 时触发整页重载；已在内存运行的旧页面不会重新拉取入口脚本，每次部署升级都会持续出现前后端版本错配。

## Decision

1. **同源构建标识随 API 与 FHIR 响应返回**：在 `packages/contracts/src/workspace-error.ts` 定义 `WEB_BUILD_VERSION_HEADER = 'X-ClinMesh-Web-Build'` 并共享 `parseAssetHashFromPath`，与既有异常上报复用 `assetHashSchema`（8 位 base64url Vite 入口哈希）。`apps/server/src/http/app-runtime-handlers.ts` 提供 `parseWebBuildVersionFromHtml`（剥离 HTML 注释并跳过内联 `<script>` 正文）与 `createWebBuildVersionReader(webRoot)`，从所服务 `index.html` 的 `<script type="module" src=".../assets/main-<hash>.js"></script>` 解析构建标识并按 `ino:size:mtimeMs:ctimeMs` 缓存，使服务不重启时的 Web 重建也能立即反映新标识；`apps/server/src/app.ts` 在挂载 `webRoot` 时于 `createRequestContextMiddleware` 提前读取并写入 `WeakMap`，确保 `/api`、`/api/*`、`/fhir`、`/fhir/*` 的正常响应、404 与 `createAppErrorHandler` 同步返回的 HIS/FHIR 500 响应均携带该头。响应已有 `Access-Control-Allow-Origin` 时按去重且不改写 `*` 的方式追加到 `Access-Control-Expose-Headers`，不改动既有 `X-Content-Type-Options`、CSP 或其他安全头；未挂载 `webRoot`、文件缺失或开发态无入口哈希时不发送。
2. **统一请求层比较与安全时机静默重载**：新增无循环依赖模块 `apps/web/src/shell/web-version-sync.ts`，承载原 `section-error.ts` 的 `buildVersion()` 与 `reloadOnce(guardVersion?)`（`section-error.ts` 保持重导出），并导出 `hasActiveModalOverlay()` 与 `MODAL_OVERLAY_SELECTOR` 供 `features/voice/consultation-voice-bar.tsx` 共用。`apps/web/src/shell/api-transport.ts` 追踪所有非 `GET`/`HEAD` 在途写请求，并在 `finally` 中读取响应头 `X-ClinMesh-Web-Build`（先完成 `endApiMutation()` 再比对，确保严格 schema 拒绝抛出 `UNEXPECTED_RESPONSE` 时仍能捕获新标识）。绕过 `api-transport.ts` 的业务请求亦已接入：`features/voice/voice-api.ts`（`synthesizeSpeechWav`、`uploadRecording` 计入写请求并上报头，`getVoiceConfig` 上报头）、`plugins/lakehouse/research-space.tsx`（`export.csv` `POST` 计入写请求并上报头），以及 `features/outpatient/workspace-events.ts` 与 `features/longitudinal-care/care-operations-events.ts` 的 SSE 连接响应上报头；`section-error.ts` 的 `keepalive` 诊断上报不阻塞重载。开发模式（`buildVersion()` 为 `null`）、缺失/非法响应头或与当前构建一致的响应不触发重载；已检测到新构建等待安全时机期间，迟到或缓存的旧构建响应以及已尝试过但不同于当前等待目标的构建响应都不会取消待换新状态。版本不一致时仅在无在途写请求、无正在进行的指针按下/键盘激活交互、`document.activeElement` 不是可编辑控件（使用 `instanceof` 收窄并跳过 `readonly`/`disabled` 与非文本输入类型）、且无可见对话框（`dialog[open]`、`[role="dialog"]`、`[role="alertdialog"]`、`[aria-modal="true"]`）或展开态问诊浮窗（`[data-consultation-pip]`）时静默执行 `location.reload()`，界面不显示任何提示文案。条件不满足时按需挂载 `focusout`（跳过直接移向另一可编辑控件的 `relatedTarget` 过渡）、`pointerdown`/`pointerup`/`pointercancel`、`keydown`/`keyup`、`click`（抬起或点击后延后宏任务与一帧，确保 `mousedown → click` 发起的写入或弹层挂载先落地）、`window.blur`、`visibilitychange` 与 `MutationObserver`（监听 `open`/`hidden`/`aria-hidden`/`aria-modal`/`role`/`data-closed`/`data-consultation-pip` 与子树增删）等待条件解除后重判，不使用高频轮询。
3. **独立有限记录守卫防覆盖与防循环**：`clinmesh.workspace-reload:v1` 存储经 `zod.strictObject` 校验的 `{ chunk?: assetHash | 'unknown', pairs: string[] }`（`pairs` 去重且上限 `16`）。失效代码块恢复（无参 `reloadOnce()`）只读写 `chunk`，版本对齐（`reloadOnce(`${current}->${serverBuild}`)`) 只读写 `pairs`，两者互不覆盖；停留在旧 `index.html` 时交替触发块失效与版本对齐、或服务端在两构建间回滚抖动（`New1 → New2 → New1`）均不会重复重载同一项；成功进入新构建后仍保留该构建一次失效代码块恢复机会。`sessionStorage` 访问异常时放弃自动重载；损坏 JSON 按空记录恢复。
4. **重载前一次性保留门诊医生选中病例**：`reloadOnce` 在通过守卫并写入 `sessionStorage` 后执行通过 `registerBeforeReload` 注册的回调。门诊医生工作台（`apps/web/src/features/outpatient/doctor-case-controller.tsx`）复用 `@clinmesh/contracts/his` 的 `doctorQueueViewSchema` 加 `'completed'` 定义快照 schema，写入前先执行 `safeParse`（失败则跳过写入不阻断重载），将 `{ caseId, queueTab, scope }`（`scope` 绑定账号与完整 Actor）写入 `clinmesh.doctor-case-reload:v1`，并注册 `registerSignOutCleanup` 在退出登录时清理；下次挂载时若 URL 未指定 `caseId` 且 `scope` 匹配，则一次性恢复选中病例与队列页签（包括通过 `initialSelectedCaseId` 透传给 `DoctorCompletedCaseLibrary` 的已完诊病例；单页完整列表中不存在时回退至既有空状态）并在 `useEffect` 中立即清除（兼容 React StrictMode 双重渲染），不改变正常进入工作站的默认选择行为。

## Alternatives considered

- **放宽前端严格 Zod schema（允许未知字段）**：会掩盖真正的数据合同破坏并削弱身份核对等安全边界，无法解决逻辑或状态机演进引起的版本错配，不符合既定严格校验原则。
- **弹出“发现新版本，请刷新”横幅或按钮**：违背产品零干扰原则，且用户忽略横幅时仍会持续遇到旧前端解析新数据的故障。
- **定时轮询构建清单接口（如 `/version.json`）**：增加额外网络请求和状态维护；而现有所有业务 API 请求已统一经过 `api-transport.ts`，随响应头下发零额外往返，并天然在版本错配发生的同一请求上发现升级。
- **只保存目标哈希而不包含当前哈希**：若某次升级重载成功后新构建的按需模块又紧接着因下一次发布而 404，单一目标哈希会与新构建的失效代码块守卫冲突，抑制一次本应发生的恢复重载。

## Consequences

- 部署新版本后，已打开的门诊医生工作站在空闲时机静默切换至新构建，保持原路由与当前选中病例，无需用户手动刷新；正在输入、写入、打开对话框或展开问诊浮窗时不会被打断。
- 每个 API 与 FHIR 请求在启用 `webRoot` 时多一次 `stat(index.html)`（缓存命中时不读文件内容）；文件缺失或异常时静默降级为不发送标识，不阻断接口。
- 目前仅门诊医生工作台接入了重载前选中项的一次性保留；分诊、挂号、收费、药房、住院与随访运营台仍仅在内存保存选中项，重载后回到各工作台默认选中状态，若后续有需要可复用同一 `registerBeforeReload` 机制接入。
- 患者端 H5（`apps/patient-h5`）暂未接入本机制，其请求未走职工端 `api-transport.ts`。
