# 前端架构

本文是 ClinMesh 6 包单仓架构下的前端代码归属、依赖方向、UI 原语、协同桥接与实时语音规范。系统业务和接口设计见[系统架构](architecture.md)。

## 目标拓扑

```text
apps/web (Vite + React 19.2) ──┬──> packages/ui (@ui-sdk/react 原语、外观主题引擎与受控桥接出口)
                               ├──> packages/core (无平台领域纯函数与客户端规则)
                               └──> packages/contracts (Zod schema、DTO、Operation Catalog)

apps/server (Hono on Node.js) ─┬──> packages/core
                               └──> packages/contracts

apps/cli ──────────────────────┴──> packages/contracts
```

6 个 workspace 包遵循清晰的单向依赖，由 `pnpm verify:boundaries` 强制校验：`packages/contracts` 与 `packages/core` 不接触 DOM、浏览器存储或环境变量；`packages/ui` 基于 `@ui-sdk/react` / `@ui-sdk/core` 提供视觉 primitives 与外观主题引擎，不导入 `packages/core` 或业务实体；全部临床工作台、多空间壳层、临床助手界面与语音交互集中在 `apps/web`。

## 应用职责

### Web

`apps/web` 是基于 Vite 与 React `19.2` 的单页应用（SPA），负责浏览器启动、多空间主导航轨（`AppRail`：临床工作台、全屏聊天 `/chat`、个人智能体 `/agents`、临床科研 `/research`、设置中心 `/settings`）、全局 `Ctrl+K` 命令面板、cookie/CSRF 与业务路由。开发时将 `/api`、`/fhir` 与实时语音 WebSocket 代理到 Node.js 服务。

岗位复用应用私有的卡片组合，`packages/ui` 继续只拥有通用 primitive 与外观引擎。TanStack Query 保存服务端状态，Zustand 只保存空间导航记忆、队列收起、页签、临床助手视觉存在态和按身份隔离的门诊／住院模式；输入与来源仍归原业务表单。收费员模式同步页头与逻辑工作区，逻辑 `inpatient` 导航落在实际 `/billing` 路由，不改变角色授权。壳层与布局决策见[多空间导航与外观主题引擎](decisions/implemented/architecture/2026-11-28-app-shell-rail-and-appearance-system.md)与[卡片工作台 Note](decisions/implemented/architecture/2026-10-30-workspace-card-composition.md)。

Web HTTP adapter 为 fetch、完整响应体读取和 schema 校验设置 30 秒统一期限，并把 network、timeout、caller cancellation、非 JSON 和 schema mismatch 转换为 `ApiClientError`。岗位页面只从受控错误 code 和 conflict 字段生成本地化反馈，不显示未分类异常原文。住院写入使用[绑定原意图的恢复](decisions/implemented/bug-fix/2026-10-20-inpatient-command-intent-recovery.md)，在结果未确认时保留原输入、预期版本和幂等键，并锁定新意图。应用根 Error Boundary 捕获渲染异常并提供重新挂载入口；它不复制 TanStack Query 状态，也不自动重试可能已经到达 Server 的写操作。

### UI 一致性与 `@ui-sdk/react` 协同桥接

前端全部可交互按钮、选择框、输入框与复合控件统一使用 `@clinmesh/ui/components/*` 原语，禁止在 `apps/web/src` 的 `.tsx` 中手写裸 `<button>`、`<select>`、`<input>`、`<textarea>`。

`apps/web/src/app/ui-agent-bridge.ts` 负责把工作台可见控件、变更历史与人工编辑保护暴露给后端 `pi-durable` 临床助手（Park Bridge）：`apps/web/src` 仅允许直接导入 `@ui-sdk/react/agent`，`@ui-sdk/react/history` 与 `@ui-sdk/react/observe` 经 `@clinmesh/ui/lib/ui-sdk-bridge` 受控出口转发。上述约束由 `pnpm lint:ui-consistency` 持续守护。临床助手执行界面导航、预填草稿与高危确认卡片时，联动 `AgentPresenceOverlay` 展示实时操作轨迹与一键停止入口，且绝不覆写医生手工编辑的未保存字段。

### 实时语音架构

门诊问诊提供实时语音条（`apps/web/src/app/voice/consultation-voice-bar.tsx`）：

- **双通道语音识别（STT）与语音合成（TTS）**：优先通过同源 `/api/voice/*` 接入服务端代理的阿里云百炼 Paraformer 实时语音识别与 Sambert 语音合成（密钥仅保存在服务端环境，绝不暴露给浏览器）；未配置服务端语音凭证或通道不可用时，自动平滑降级到浏览器原生 Web Speech API。
- **麦克风设备选择与无障碍快捷键**：设备选择器复用 `@clinmesh/ui/components/select`，工具栏支持键盘方向键漫游焦点、`M` 键隐私静音暂停与非输入态 `Space` 长按说话，且自动避让输入框、按钮、页签与下拉控件（`[role="combobox"]`）。

### Server

`apps/server` 是运行于 Node.js 的 Hono 后端应用。它负责 HTTP/FHIR adapter、鉴权、共享 Command、SQLite adapter、`pi-durable` 临床助手与患者代理运行时、百炼实时语音代理和可部署构建中的 Web 静态资源 fallback。浏览器与服务端保持同源；单实例运行与持久化约束分别由[系统架构](architecture/system.md#部署拓扑与单实例约束)与[存储合同](architecture/storage.md)拥有。

## 共享包

### contracts

`packages/contracts` 是所有运行时共享的 wire 定义：Zod schema、DTO、`hisOperationCatalog`、`agent-capabilities`、`agent-sessions`、`voice`、FHIR 辅助类型和错误码。网络和持久化输入先由这里的 schema 校验。

不得放入 React hook、fetch 实现、DOM 类型或平台配置。

### core

`packages/core` 保存无平台领域函数、状态转换、query key 规则和 API client 基础。代码不能读取 DOM、`localStorage` 或 `process.env`。

### ui

`packages/ui` 保存基于 `@ui-sdk/react` / `@ui-sdk/core` 的视觉 primitives、多主题外观引擎（`packages/ui/src/appearance/`）、语义 token、无障碍模式以及 `@ui-sdk/react` 桥接辅助导出（`packages/ui/src/lib/ui-sdk-bridge.ts`）。它不导入 `packages/core`，也不出现 Patient、Encounter、Medication 等业务概念。

尺寸、主题、组件组合与真实目录由[临床 UI 设计合同](ui/design.md)统一说明。

## 阅片器

放射检查与病理切片的阅片器位于 `apps/web`，按需懒加载（`React.lazy`）以避免 Node 纯函数测试加载 DOM 依赖。

阅片器由外壳和渲染引擎组成。外壳负责序列导航、全屏与返回、像素不可用时的提示，以及把“首次有图像成功显示”通知给调用方；调用方用它决定是否开放确认已阅。调用方只提供检查的读取描述和一个按相对路径读取像素块的函数，不知道序列如何组织像素；阅片器不知道检查来自门诊申请还是管理员复核预览。

`apps/web/src/app/imaging/imaging-engines.ts` 为每种序列 `kind` 登记一个条目：渲染引擎、引擎自己声明的像素块位置到相对读取路径的转换，以及外壳工具栏中的序列摘要。外壳按序列的 `kind` 取条目，只把引擎给出的位置交给同一条目换成路径，不构造也不解读位置。新增像素组织方式时，在契约中增加 `kind`，实现引擎并登记条目；外壳、放射页面和管理员复核页面不变。

`frame-stack` 条目是灰度堆叠引擎，CT 与胸片共用，像素块路径为 `frames/{帧}/blocks/{块}`。它用 canvas 渲染，按帧读取并缓存像素：同一阅片器同时最多四个像素块请求，解码缓存不超过 64 MiB 并按最久未用淘汰；换帧、切换序列或切换病例时取消未完成的请求，迟到的结果不会显示，读取失败时可重试。支持滚轮与方向键连续翻片（滚轮使用非被动监听，不带动页面滚动）、缩放平移、CT 窗位预设（肺窗、纵隔窗、骨窗）、拖动调窗、胸片灰度反相和复位。比例、方向标记和默认窗跟随画面上实际显示的帧；CT 手动调整的窗用于整组层面，胸片各幅（如正位与侧位）使用各自的默认窗。

显示正确性分两段负责。摄取时，服务端 `apps/server/src/infrastructure/imaging-assets/dicom-canonical.ts` 把 DICOM 规范为固定格式：CT 换算为 HU，像素翻转到放射学显示方向，层面按位置排序，胸片的 MONOCHROME1 反转为统一黑白方向并算出各幅默认窗；阅片器读到的帧已是规范结果，不再做这些换算。显示时，窗宽窗位、显示反相、纵横比例和视口适配是 `@clinmesh/core/imaging-display` 中不读取 DOM 的纯函数，同一组函数在 Node 与浏览器中结果一致。阅片状态（哪些申请的影像已展开、哪些报告的影像已显示过）由页面持有，人工点击与 Agent 导航阅片写入同一份状态。

`tiled-pyramid` 条目是 RGB 分层瓦片引擎，病理切片使用，瓦片路径为 `levels/{层级}/tiles/{列}/{行}`，第 0 层是最高分辨率。平移、连续缩放、导航小图和瓦片调度由 OpenSeadragon（BSD-3-Clause）完成，用二维 canvas 绘制；页面提供放大、缩小、复位按钮和倍率读数，一次会诊的多张切片用外壳的序列按钮切换。OpenSeadragon 不按 URL 读取任何内容：瓦片位置交给外壳的读取函数，返回的 JPEG 字节解码后画到每个瓦片自己的 canvas 并立即释放解码结果，行末与列末的瓦片只保留层级范围内的部分；内置导航按钮会从固定路径请求图片，因此关闭。主视图与导航小图合计同时最多六个瓦片请求，主视图的解码缓存不超过 64 MiB（按瓦片 RGBA 字节折算为条目数）。切换切片或病例时取消未完成的请求并销毁阅片器，迟到的瓦片不会显示；瓦片读取失败时提示并可重试。切片的 ICC profile 不应用于显示，页面注明未做颜色管理。

切片金字塔的几何与倍率规则是 `@clinmesh/core/imaging-pyramid` 中不读取 DOM 的纯函数：各层相对第 0 层的降采样倍数取自实际层级尺寸，不要求逐级减半（原生 20× 切片的层级在 5× 之后跳到 1.25×）；显示层级取“一个层级像素不小于半个设备像素”的层级中分辨率最高者，与 OpenSeadragon 的选择一致；倍率读数按第 0 层像素间距和当前屏幕比例换算（10× 对应 1 µm/px），最高显示 20×，缩放上限是第 0 层像素与屏幕像素一比一且不超过 20×。引擎把这些函数接入 OpenSeadragon 的瓦片源，选型依据见 [Agent Note](decisions/implemented/architecture/2026-10-02-slide-pyramid-engine.md)。

## 状态所有权

- TanStack Query 是服务端状态唯一客户端缓存。
- Zustand 只保存筛选、空间导航记忆、工作台布局、临床助手视觉态、未提交草稿、弹窗和临时选择。
- 当前 Patient/Encounter context 由路由或服务端 Actor context binding 驱动，store 只能镜像平台 plumbing 所需的稳定标识。
- Command 成功后精确失效 Query，临床助手会话通过 SSE 流订阅 `pi-durable` 实时快照并在高危提交落库后推进 `mutationVersion` 联动刷新，不把服务端 payload 镜像进 Zustand。
- 会导航、支付、发药、退费或确认的流程等待服务端成功后再清理本地状态。
- 跨患者连续办理只保存具名导航快照，不缓存第二份服务端队列事实；原输入与原写意图按完整身份和患者绑定，持久成功处理独立于挂载组件。住院工作台只用挂载时已有的原意图恢复患者定位，实时提交不自动选人或切换布局；待确认期间保留当前患者的原位查看，未选患者的工作台继续显示本岗位原操作的失败提示。具体行为见[住院与手术流程](architecture/inpatient-workflows.md)、[患者库开始](architecture/simulation.md#103-场景定义)及[连续办理与原回执恢复决策](decisions/implemented/architecture/2026-11-10-clinical-batch-draft-and-receipt-recovery.md)。
- 首诊与复诊在提交时固定目标病例，防止候诊队列轮询先移除病例而取消详情读取。成功后优先读取刷新后的完整队列；队列读取失败或当前页没有该病例时，可用本次 Command 成功回执中的状态完成导航。导航仅在原工作台仍挂载且仍选中该病例时执行；卸载后继续完成必要的数据刷新，不改变当前视图。

## 构建和发布

| 目标 | 构建入口 | 发布节奏 |
| --- | --- | --- |
| 6 包全量构建（Web + Server + CLI） | `pnpm build` | 单实例 Node.js 构建与持久卷部署（Server 直接托管 `apps/web/dist` 静态资源） |
| 静态质量门禁 | `pnpm verify:boundaries && pnpm typecheck && pnpm lint && pnpm lint:ui-consistency && pnpm doc-sync` | 每次跨包或前端结构调整前验证 |

## 禁止的共享方式

- 不在 `packages/core` 中用 `typeof window` 隐藏平台分支。
- 不让 `packages/ui` 导入 `packages/core` 或任何临床领域模型。
- 不在 `apps/web/src` 中绕过 `@clinmesh/ui` 直接编写裸原生表单控件或直连未放行的 `@ui-sdk/react/*` 子路径。
- 不复制 API response type 后用 TypeScript cast 绕过 schema。
- 不为临床助手复制第二份 HIS 状态机、Query cache owner 或绕过 Park+Signal 的高危写入通道。
