# 前端架构

本文拥有 ClinMesh Web 工作台与共享前端包的代码归属、依赖拓扑、多空间壳层、状态所有权与阅片器渲染架构。系统业务与接口合同见[系统架构](../ARCHITECTURE.md)，视觉 Token 与组件规范见[临床 UI 设计合同](../DESIGN.md)。

当前交付的运行前端为基于 React 19 + Vite + `@ui-sdk/react` + Tailwind CSS 4 的单实例 Web 工作台（`apps/web`）以及同样基于 React 19 + `@clinmesh/ui` 的独立患者端（`apps/patient-h5`），两者经 `@clinmesh/openui` 共享生成式界面组件；交互式文档门户为基于 Rspress 的 `apps/docs`（复用 `@clinmesh/ui` 与 `@clinmesh/ontology`）。多端原生客户端不在当前交付范围，远期方向见[演进路线图](../ROADMAP.md)。

## 包拓扑与依赖方向

```text
apps/web        (Vite + React 19: shell/ + 13 features/* + 5 lazy plugins/*) ──+──> packages/ui              (@ui-sdk/react 原语 + 主题引擎)
                                                                                ├──> packages/openui/clinical (医生助手生成式视图与懒加载 chart.js)
                                                                                ├──> packages/core            (无平台领域纯函数与 API client)
                                                                                └──> packages/contracts       (Zod schema / DTO / Operation Catalog)

apps/patient-h5 (Vite + React 19: /p/* 独立患者端) ──────────────────────────+──> packages/ui              (语义 Token 与基础组件)
                                                                                ├──> packages/openui/patient  (预问诊白名单与纯 SVG 交互，零 chart.js)
                                                                                └──> packages/contracts       (patient-channel / visit-fact-display)

apps/server     (Hono 模块化单体: kernel/ + modules/*) ────────────────────+──> packages/contracts
                                                            ├──> packages/core
                                                            ├──> packages/openui/validator (纯运行时校验，无 React/DOM)
                                                            ├──> packages/data-foundation  (统一数据底座与湖仓治理)
                                                            └──> packages/agent-mirage     (可选 Mirage 只读 VFS + 虚拟 CLI，懒加载)

apps/docs       (Rspress 交互式文档门户) ───────────────────+──> packages/ui              (真实 UI 组件复用)
                                                            ├──> packages/ontology        (自包含业务本体解析与校验)
                                                            └──> packages/contracts       (Operation Catalog 投影)

packages/core            ──> packages/contracts
packages/ontology        ──> packages/contracts
packages/openui          ──> packages/contracts, packages/ui (仅 clinical/patient 渲染层使用 UI 与 React)
packages/data-foundation ──> packages/contracts (零 Mirage / Hono / React 依赖)
packages/agent-mirage    ──> packages/contracts
```

依赖约束由基于 TypeScript AST 的 `pnpm verify:boundaries`（[`scripts/verify/verify-package-boundaries.ts`](../../scripts/verify/verify-package-boundaries.ts)）强制检查：

- `packages/contracts`：所有运行时共享的 wire 定义（Zod schema、DTO、HIS Operation Catalog、数据治理契约、Agent 能力清单与会话契约、语音契约、FHIR 辅助类型与错误码）。不得放入 React hook、fetch 实现、DOM 类型或平台配置。
- `packages/core`：无平台领域纯函数（临床风险评分、专病组套禁忌预筛、药事安全、剂量换算、影像／切片几何显示规则、Query key 规则与无平台 API client 基础）。禁止读取 DOM、`localStorage` 或 `process.env`。
- `packages/ui`：基于 `@ui-sdk/react` 与 `@ui-sdk/core` 的通用交互原语（24+ 项高密度临床与科研组件）、语义 Token 与外观主题引擎（`packages/ui/src/appearance/`）。不导入 `core`、`ontology`、`data-foundation` 或 `agent-mirage`，也不出现 Patient、Encounter、Medication 等医院业务概念。
- `packages/openui`：医患共用的声明式生成式界面包，通过三个子路径导出物理隔离（全包禁止依赖 `core`、`ontology`、`data-foundation`、`agent-mirage`、`@clinmesh/server` 及 `apps/*`）：
  - `@clinmesh/openui/validator`（`src/validator/`）：纯运行时校验与守卫，禁止导入 React、`chart.js`、`@openuidev/react-lang`、`@clinmesh/ui` 以及 `src/clinical/` 或 `src/patient/`；`apps/server/src/` 非测试源码仅允许导入该子路径，禁止引入 `clinical`、`patient` 或包根入口。
  - `@clinmesh/openui/clinical`（`src/clinical/`）：供 `apps/web` 临床助手使用（含懒加载 `chart.js` 渲染器），禁止导入 `src/patient/`。
  - `@clinmesh/openui/patient`（`src/patient/`）：供 `apps/patient-h5` 预问诊白名单渲染与纯 JSX `<svg>` 身体部位交互使用，禁止导入 `chart.js` 与 `src/clinical/`。
- `packages/ontology`：自包含的业务本体解析、跨模型引用校验与只读图谱查询包，供 `pnpm verify:ontology` 与 `apps/docs` 使用，不依赖服务端或数据库运行时。
- `packages/data-foundation`：独立数据治理底座（`clinmesh.asset.v1`/`contract.v1`/`pack.v1`、Data Catalog SQLite、`BlobStorePort`、Local/S3/R2/HF/HTTPS 分发、SQL on FHIR v2、可选 DuckLake 与外部 Recipe Runner 协议），仅依赖 `contracts` 与 Node 基础设施库，禁止导入 React、Hono、`ui`、`agent-mirage` 或 `apps/server`。
- `packages/agent-mirage`：可选 Mirage 只读 VFS 探索与虚拟 `clinmesh` CLI 适配包，仅依赖 `contracts` 与 Mirage / `pi-durable` 包，禁依赖 `data-foundation`，不反向侵入核心包或 Web 工作台。

## 应用职责

### Web（`apps/web`）

`apps/web` 是基于 React 19 与 Vite 的 SPA，承载十一个医院岗位工作台及跨岗位一级应用空间，开发时将 `/api`（含 SSE 与 `/api/voice/stt` WebSocket）和 `/fhir` 代理至本地 Node.js Hono 服务。原平铺目录 `apps/web/src/app/` 已彻底退役并由边界门禁禁止回流，源码收敛为 `apps/web/src/shell/`、13 个按后端垂域对齐的 `apps/web/src/features/*` 模块（`clinical-proposal`、`longitudinal-care`、`outpatient`、`inpatient`、`diagnostics`、`pharmacy`、`billing-drg`、`cds`、`simulation`、`assistant`、`voice`、`settings`、`data-governance`）与 5 个可独立删除的懒加载前端插件目录 `apps/web/src/plugins/*`（`collaboration-canvas`、`remote-distribution`、`imaging-viewer`、`lakehouse`、`medical-spatial`）：

- **多空间应用壳层、导航与插件插槽（`apps/web/src/shell/`）**：`workspace-shell.tsx` 与 `app-rail.tsx` 提供常驻左侧主导航轨（`56px` 图标轨 / `198px` 展开 / 专注隐藏）与统一 `AppShellCard` 浮卡壳层，连接临床工作台、全屏聊天（`/chat`）、个人智能体（`/agents`）、设置中心（`/settings`）、随 `lakehouse` 显隐的临床科研空间（`/research`）以及随 `medical-spatial` 独立显隐的三维影像工作台空间（`/imaging`，运行态经顶栏插槽融入单行 48px 顶栏），配顶部 `2px` `NavigationProgress`、`space-navigation-store.ts` 路径记忆与全局 `Ctrl+K` `command-palette.tsx`（详见[多空间导航轨与主题引擎决策](../decisions/implemented/architecture/2026-11-28-app-shell-rail-and-appearance-system.md)）。`plugin-registry.tsx` 基于 `GET /api/his/v1/operations` 的 `bootedModules` 与 `import.meta.glob` 懒加载插槽动态挂载 5 个前端可选插件，确保核心页面与主入口包零静态导入重型插件依赖（详见[可选插件迁出与预设默认状态统一决策](../decisions/implemented/architecture/2026-12-08-optional-plugins-extraction-and-preset-defaults.md)与[Medical Spatial 可选侧车插件决策](../decisions/implemented/architecture/2026-12-29-medical-spatial-optional-plugin.md)）。
- **模块装配与离仓分发设置（`features/settings/` + `features/data-governance/` + `plugins/remote-distribution/`）**：设置中心提供 `modulesAndPacks`（展示 [后端模块依赖拓扑](system.md#模块化单体)，执行诚实开关契约——`core`/`domain` 模块锁定 ON，未安装的可选插件锁定并提示未安装，已安装的 9 个 `optional` 插件可切换，支持实时关闭依赖链校验、待重启横幅、受管运行器一键安全重启 `exit code 75`、启动失败 `last-known-good` 回滚告警以及声明式数据包按新 `Epoch` 热切换）；启用 `remote-distribution` 插件后通过懒加载插槽暴露 `artifactRemotes`（配置 Local / S3(R2) / Hugging Face / 只读 HTTPS 远端、执行 `clinmesh.pack.v1` 推送拉取与 fail-closed 可见性守卫）。
- **内置临床助手与 UI 桥接（`features/assistant/` + `shell/ui-agent-bridge.ts`）**：`clinician-assistant-sidebar.tsx` 消费 `/api/agents/*` SSE 流与审批接口，`ui-agent-bridge.ts` 将服务端挂起的 UI 动作经 `@ui-sdk/react` 映射到工作台控件，并由 `agent-presence-overlay.tsx` 渲染可开关的非阻塞执行视觉反馈。
- **内置语音交互（`features/voice/`）**：封装 16 kHz PCM 采音、阿里云百炼 Paraformer 实时 STT WebSocket 客户端、Sambert WAV 播放与浏览器 Web Speech 自动回退，接入患者问诊栏（`consultation-voice-bar.tsx`）与助手输入栏（`assistant-voice-dictate-button.tsx`）。
- **HTTP 适配与错误恢复（`shell/api-client.ts`、`shell/api-transport.ts`、`shell/web-version-sync.ts`）**：Web HTTP adapter 为 fetch、完整响应体读取和 schema 校验设置 30 秒统一期限，将网络、超时、取消、非 JSON 与 schema 失配转换为 `ApiClientError`。`api-transport.ts`（以及语音 TTS/录音上传/配置、科研 CSV 导出和 `workspace/events` SSE 响应）同时读取服务端返回的 `X-ClinMesh-Web-Build` 构建标识并与 DOM 入口哈希（`buildVersion()`）比对；不一致且非开发模式时，在无在途写请求、无进行中的指针/键盘点击交互、无聚焦可编辑控件、无打开对话框或展开态问诊浮窗的安全时机经 `reloadOnce` 静默重载（`clinmesh.workspace-reload:v1` 保存经 `zod` 校验的 `{ chunk?, pairs }` 独立记录防互覆与循环，条件不满足时经事件监听与 `MutationObserver` 等待解除，零提示文案），重载前由门诊医生工作台通过 `registerBeforeReload` 一次性写入（`safeParse` 校验并注册退出清理）并在挂载后恢复在诊、待诊与已完诊页签的选中病例（详见[服务升级后前端版本对齐与静默重载](../decisions/implemented/bug-fix/2026-12-21-web-version-skew-silent-reload.md)与[工作台旧模块恢复与异常上报](../decisions/implemented/bug-fix/2026-12-20-workspace-chunk-recovery.md)）。岗位页面只从受控错误 code 与 conflict 字段生成本地化反馈；住院与批量写入遵循[绑定原意图的恢复](../decisions/implemented/bug-fix/2026-10-20-inpatient-command-intent-recovery.md)，根 Error Boundary 捕获渲染异常而不自动重放写请求。

岗位与空间在会话、岗位、世界模式、演示配置（`demoProfile`）及模块可用性裁决后按需加载：岗位工作区映射采用“默认工作区 + 允许进入工作区集合”（`roleWorkspaceAccess`），随访护士默认且仅允许 `/care-operations`（仍严格隔离门诊、住院与临床签批），门诊医生默认 `/consultation` 且在 `longitudinal-care` 启用时允许跨工作区进入 `/care-operations` 只读查看并返回接诊台；`longitudinal-care` 关闭（如 `P-01`）时导航、角色切换器、职工创建下拉与路由守卫自动隐藏或拦截随访入口；`sandbox × full-hospital` 默认演示配置 `m1-outpatient` 下同样隐藏并拦截随访护士、住院相关岗位、照护计划、病理会诊以及长期入组与多包操作入口（见[首期门诊演示配置决策](../decisions/implemented/architecture/2026-12-17-m1-demo-profile-configuration.md)）。工作面加载失败时由局部错误边界重试，助手复用侧栏边界，收起时静默。常驻外壳登记全部业务私稿命名空间，退出先作废再由各模块清理；未装入模块在下次读写前按原业务规则清理，并保留未知结果恢复所需的原尝试与关联证据。清理失败不得回显旧私稿，也不得阻止退出。首屏计量见[测试合同](../TESTING.md#性能合同)与[随访运营台与多工作区路由决策](../decisions/implemented/architecture/2026-12-13-care-operations-multi-workspace-entry.md)。

### Server（`apps/server`）

`apps/server` 是运行于 Node.js 的 Hono 模块化单体后端应用，由薄 `src/kernel/` 与 [L1–L4 规范模块](system.md#模块化单体)（`src/modules/*`，含 9 个按需加载可选插件）组成，经 `ModuleHost` 按 `.data/runtime-assembly.json` 拓扑装配，提供 HTTP/FHIR/SSE/WebSocket adapter、鉴权、共享 Command、`pi-durable` 助手运行时、数据治理与装配 API、可选语音代理／远端分发／协作画布／影像阅片器／湖仓／Mirage 探索／三维影像侧车、SQLite adapter 以及生产构建中的 Web 静态资源 fallback。挂载 `webRoot` 时，服务端从所服务 `index.html` 的入口脚本解析并按文件元数据缓存构建哈希，随 `/api` 与 `/fhir` 响应（含错误处理路径）返回 `X-ClinMesh-Web-Build` 供已打开页面检测版本错配；未挂载或无入口哈希时不发送。单实例运行与持久化约束分别见[部署拓扑与单实例约束](system.md#部署拓扑与单实例约束)与[存储与事务](storage.md)。

### 交互式文档门户（`apps/docs`）

`apps/docs` 使用 Rspress 构建公开静态文档门户，按 `apps/docs/public-manifest.ts` 白名单投影仓库 Markdown、门诊业务本体切片与素材，直接复用 `@clinmesh/ui` 组件与 `@clinmesh/ontology` 查询层呈现本体图谱浏览器与纯前端确定性 `ActionPlayground`（不连接真实后端、数据库或外部模型，取舍见[交互式文档门户与本体决策](../decisions/implemented/architecture/2026-11-29-interactive-docs-ontology-portal.md)）。

## 阅片器

放射检查与病理切片的阅片器位于可选插件目录 `apps/web/src/plugins/imaging-viewer/`，通过 `shell/plugin-registry.tsx` 的 `ImagingViewerSlot` 按启用状态与展开时机懒加载，避免 Node 纯测试环境与主入口 bundle 引入浏览器 DOM 或 OpenSeadragon 重型依赖；插件关闭时临床页面仅渲染完整文字报告。

阅片器由外壳和渲染引擎组成。外壳负责序列导航、全屏与返回、像素不可用时的提示，以及把“首次有图像成功显示”通知给调用方；调用方用它决定是否开放确认已阅。调用方只提供检查的读取描述和一个按相对路径读取像素块的函数，不知道序列如何组织像素；阅片器不知道检查来自门诊申请、住院检查还是管理员复核预览。

`apps/web/src/plugins/imaging-viewer/imaging-engines.ts` 为每种序列 `kind` 登记一个条目：渲染引擎、引擎自己声明的像素块位置到相对读取路径的转换，以及外壳工具栏中的序列摘要。新增像素组织方式时，在契约中增加 `kind`，实现引擎并登记条目，外壳与业务页面不变。

`frame-stack` 条目是灰度堆叠引擎，CT 与胸片共用，像素块路径为 `frames/{帧}/blocks/{块}`。它用 canvas 渲染，按帧读取并缓存像素：同一阅片器同时最多四个像素块请求，解码缓存不超过 64 MiB 并按最久未用淘汰；换帧、切换序列或切换病例时取消未完成的请求，迟到的结果不会显示，读取失败时可重试。支持滚轮与方向键连续翻片（滚轮使用非被动监听，不带动外层容器滚动）、缩放平移、CT 窗位预设（肺窗、纵隔窗、骨窗）、拖动调窗、胸片灰度反相和复位。显示正确性分两段负责：摄取时由服务端 `dicom-canonical.ts` 规范为 HU、放射学方向与默认窗；显示时由 `@clinmesh/core/imaging-display` 纯函数计算窗宽窗位、反相与视口适配。

`tiled-pyramid` 条目是 RGB 分层瓦片引擎，病理切片使用，瓦片路径为 `levels/{层级}/tiles/{列}/{行}`，第 0 层是最高分辨率。平移、连续缩放、导航小图和瓦片调度由 OpenSeadragon（BSD-3-Clause）完成，用二维 canvas 绘制；OpenSeadragon 不按 URL 读取任何内容，所有瓦片均经外壳读取函数解码后绘制并释放，主视图与导航小图合计同时最多六个瓦片请求，主视图解码缓存不超过 64 MiB，不应用切片 ICC profile 并在页面注明未做颜色管理。切片金字塔几何与倍率规则由 `@clinmesh/core/imaging-pyramid` 纯函数提供，最高显示 20×，引擎选型依据与实测见 [病理切片阅片引擎决策](../decisions/implemented/architecture/2026-10-02-slide-pyramid-engine.md)。

当可选插件 `medical-spatial` 同时启用且后端无头 Core 侧车与 Python 3.12 Spatial Worker 就绪时，`imaging-viewer` 对具备临床上下文的胸部 CT 平扫（`chest-ct-plain`）额外提供「2D 常规阅片 / 三维 MPR（只读）」视图切换，通过懒加载插槽 `MedicalSpatialClinicalViewerSlot` 经同源白名单流式 Core 代理 `/api/medical-spatial/v1/leases/:leaseId/core/*` 驱动原生 HTML5 2D `<canvas>` 三平面 MPR（支持离屏底图分层缓存、非轴位／斜位 MRI 方向映射与非 HU 自动窗宽窗位、有界 LRU 3D 掩膜缓存）与纯 WebGL2 3D 表面渲染（GPU 缓冲回收与上下文丢失恢复，零 `iframe`、`sessionToken` 与侧车回环地址永不暴露到浏览器，关闭侧车内置助手并标注 `data-agent-hidden="true"`）；原生 `<canvas>` 首帧体数据实际绘制后单次触发既有 `onFrameShown` 放行报告已阅，切换病例、切岗、重置世代、卸载或退出登录时立即中止在途请求、阻断迟到响应并释放租约。独立 `/imaging` 科研工作台同步提供单工件标准导出（NIfTI / DICOM SEG / VTP / STL / OBJ）、SSE 实时事件流、P1 分割后处理算子、多模态配准重采样、精确表面距与血管流域分区、批注回复、多段审核差异、已保存场景与历史版本恢复；另通过懒加载插槽在 `/settings` 与 `/settings/modules` 分别挂载三维阅片默认偏好与引擎／AI 分割模型设置（含 HTTP 推理端点）。插件未启用、非 CT 检查或侧车降级时保持既有 2D `frame-stack` 与病理 `tiled-pyramid` 零改动。

## 状态所有权

住院医生确认签批时，`sessionStorage` 按账号、完整 Actor、患者和住院隔离保存幂等键与规范化命令的 SHA-256 摘要，不保存临床载荷。签批响应丢失或重新进入同一住院时，具有写权限的原医生按 `clinical-changeset.sign` 原键查询，查询前后核对会话。查询和本地结算期间禁止切岗与退出，随后重读业务数据。结果未明时只能重查回执，普通组恢复和下游退回操作均禁用。有效签批结果或签批明确拒绝才清键。

只有回执查询明确返回 `404 COMMAND_RECEIPT_NOT_FOUND` 时，原医生才能重新预演并本人确认。每次发送后明确查无回执均清空本次预演和确认。变更结束执行后，医生须先按原组权限处理失败组或人工核实结果不明的组。只有所有组均已提交或丢弃，医生才可处理下游退回组。两类处置均保留签批原键。发送前再次查询原键，已完成则结算原回执，仍未找到时相同命令沿用原键，命令变化后使用新键。刷新与查询均不自动发送签批。

- **TanStack Query** 是服务端状态的唯一客户端缓存；Command 成功后精确失效相关 Query，并结合聚焦刷新和短间隔轮询同步跨岗位状态。
- **待签批变更与医生输入**：共享控制器按病例隔离串行编辑队列；本地输入绑定编辑时所读修订，只传导本队列成功写入产生的修订，后台刷新不能升级旧表单的写入条件。任何保存失败均保留输入并阻断自动重提、签批预演与执行，仅医生显式重试恢复；响应按输入序号清理，不能清除更新的本地值；病历还须等 Query 投影已经渲染保存回执所对应或更新的修订，才能移除该本地值。病历和无需用药跨页签保留 flush 回调，签批前排空连续编辑并补齐首次病历预填字段。开具表单等待服务端成功后才清空或关闭，列表行字段草稿复用比较与采纳交互。住院目录检索在草稿保存期间保持可编辑，只禁用候选加入；保存回执不得清空当前查询。组套禁忌及待核实行在显式重套时退出可签批载荷；住院逐条核实只追加当前项，保留此前已核实项及医生编辑，完整重套仍按当前住院与目标手术清理受限项；检验名称与价格恢复按缺失编号遍历目录分页。测试保留真实 QueryClient 与控制器，替身仅位于 HTTP 边界，取舍见[门诊共享单轨决策](../decisions/implemented/architecture/2026-12-10-outpatient-shared-single-track-editing.md)。
- **用药签批核对**：单组原位确认与多组汇总均按本次预演选中的组，从同一修订的医生载荷读取剂量、频次和给药途径。门诊按处方行显示药名、数量、疗程及用药说明，住院按开立组显示药名、每次数量、长期或临时类型及原因。住院签批与药事执行共用时效和频次换算规则，`duration: 'prn'` 显示为临时医嘱，优先显示显式频次，缺省时显示 `PRN`。药名由对应目录解析，首次加载、缺项或刷新失败时禁止确认，缓存旧药名不能放行。未采纳建议不进入明细，修改后按新预演重新核对。
- **Zustand** 只保存纯客户端视图状态（队列收起、页签、空间路径记忆、按身份隔离的门诊／住院模式、外观与 Agent Presence 覆盖层瞬时态），绝不镜像服务端业务 payload。
- **住院医生待签批变更（`features/clinical-proposal/`）**：同一次住院的普通医嘱、停嘱、检查、术后重整与出院共用服务端待签批变更及底部签批栏，服务端快照由 TanStack Query 持有。客户端仅暂存尚未保存的输入意图、选择与定位状态；保存失败必须由医生显式处理后再预演，409 仅刷新已保存内容；核对后重试遵循首次编辑修订与按主体隔离队列，保留尚未保存的最新字段意图。助手草稿原位采纳或丢弃，比较内容包含当前输入缓冲；追加前排空编辑队列，基于已确认的最新字段值拼接，并保留输入序号及首次修订约束。字段错误复用现行载荷 schema，关联到对应控件的无效标记与具体错误；网络等非字段错误继续显示通用告警。单轨字段禁止表单代填，回执按本次实际应用草稿的独立医嘱组计数，定位和后台刷新保持输入焦点。业务执行与恢复合同见[处方与医嘱](orders-and-pharmacy.md#住院长期与临时医嘱生命周期)及[住院单轨签批决策](../decisions/implemented/architecture/2026-12-11-inpatient-single-track-and-investigation-actions.md)。
- **其余未提交批量私稿与持久写意图** 保存在经结构校验的 `sessionStorage`，按账号、完整 Actor 上下文、患者与就诊隔离，退出登录时执行待清理阻断。当前账号与完整 Actor 绑定的原回执恢复请求在途时，页头暂禁切岗与退出，待原回执请求与本地结算完成或失败后解除，不等待后续界面投影重读；普通发送与结果未知状态不额外锁定身份入口。强制卸载或外部身份变化仍按原合同保留未结算意图，由原身份恢复。详见[浏览器未提交私稿](storage.md#浏览器未提交私稿)与[连续办理与原回执恢复决策](../decisions/implemented/architecture/2026-11-10-clinical-batch-draft-and-receipt-recovery.md)。
- **临床助手会话流** 由服务端 `pi-durable` 持久保存并通过 SSE 推送权威快照，前端仅持有当前选中会话与输入框草稿，不建立第二份会话真源。
- 首诊与复诊提交时固定目标病例，导航仅在原工作台仍挂载且仍选中该病例时执行；会导航、支付、发药、退费或确认的流程一律等待服务端成功后再清理本地状态。

## 患者检查结果页

`apps/patient-h5` 独立挂载在 `/p/`，统一采用 React 19 + `@clinmesh/ui`（`z.config({ jitless: true })` 适配无 `'unsafe-eval'` 严格 CSP），并按子路径接入 `@clinmesh/openui/patient` 渲染预问诊白名单与纯 JSX `<svg>` 交互控件（详见[患者端 H5 统一 React 19 与三子路径共享 OpenUI 决策](../decisions/implemented/architecture/2026-12-15-patient-h5-react19-and-shared-openui.md)）。同一外壳承载三个患者应用——检查结果查看（`/p/results`）、诊前补充病史（`/p/previsit`）与院后随访登记（`/p/followup`），以及仅在沙盒允许时挂载的独立设备问诊对讲（`/p/roleplay`）；在默认演示配置 `m1-outpatient` 下，`/p/results` 与 `/p/followup` 返回 `404` 仅保留 `/p/previsit`。请求响应经 `@clinmesh/contracts/patient-channel` 的 Zod Mini 校验；`packages/contracts/src/visit-fact-display.ts` 仅供患者端与医生端共用展示，且边界门禁限制其仅对 `visit-facts.ts` 做类型引用。同一标签切换入口时清空内容，取消旧请求和轮询，移除令牌片段并重新核验。前进和后退均按各自历史项的页面标识重查，后台或离页清空未提交的出生日期。会话与更正见[患者通道认证](security-and-reliability.md#患者通道认证)。

同一外壳的 `/p/previsit` 提供中文诊前聊天、10 类经 `@clinmesh/openui/patient` 渲染的受控交互控件（含无框单/多选胶囊与懒加载三视角人体图）、单排原地切换按住听写与朗读控制、多页资料识别核对卡和复诊核对；桌面呈现响应式手机外框，小屏与窄高窗口退回全屏布局以确保输入框、添加资料与关键操作入口无遮挡，源码维持零内联样式严格 CSP。正式入口刷新后恢复当前任务（含同会话已上传资料卡回填），未携带正式凭证的直接访问进入内存隔离试诊（刷新或重新试诊即新建会话）。点击语音按键后输入栏单排原地切换为「按住说话」，松手转写完成直接发送（支持上滑取消、提前松手防护、朗读开关／停止／重播，仅在权限拒绝或断网残缺时回退至文本草稿）。浏览器把可解码图片按长边最多 2400 像素重绘到画布，编码为 JPEG 并剥离原始元数据，PDF 直接上传，单张失败不阻塞其余资料识别核对且同键重试不重复建档，药盒与处方识别结果不直接产生在用药事实。页面按会话、补件目标及版本、文件类型和提交内容分别记住未确认的幂等键，收到有效回执后只清除对应意图。切换或取消补件时清空文件选择器。原件和重试意图仅驻留当前页面内存，整页重载后原图预览无法恢复但已上传资料卡与识别摘录可经当前会话回填。页面重新可见时校验会话，撤回资料后的晚到识别结果不得重新出现在卡片或下一问。医生在接诊页按需打开[外院资料浮窗](examinations-and-reports.md#外院资料原件)。

生产验收通过 `pnpm verify:patient-entry`（[`scripts/verify/patient-entry.ts`](../../scripts/verify/patient-entry.ts)）分别合并入口静态依赖和实际加载脚本，按资源去重并逐份 gzip 后求和，每项最多 1,000,000 字节；源码边界由 `verify-package-boundaries.ts` 强制限定 `apps/patient-h5/src` 仅可导入 `react`、`react-dom`、`react-dom/client`、`lucide-react`、`zod/mini`、`@clinmesh/contracts/{patient-channel,visit-fact-display}`、`@clinmesh/openui/patient`、`@clinmesh/ui/styles.css` 与 `@clinmesh/ui/{components,hooks,lib}/*`（动态导入须为字面量）。产物校验放行上述依赖及 `@clinmesh/openui/{patient,validator}`（懒加载的 `patient-renderer.tsx` 异步 chunk 额外放行 `@openuidev/observability` 与 `zod/v4/classic`），严禁引入 `apps/web`、职工 HIS 契约、`@clinmesh/core`、`chart.js` 与 `@clinmesh/openui/clinical`。

## 构建和发布

| 目标 | 构建入口 | 发布方式 |
| --- | --- | --- |
| Web + Server + CLI + 共享包 | `pnpm build` | 单实例 Node.js 构建与本地直跑 |
| 患者 H5 | `pnpm --filter @clinmesh/patient-h5 build`，包含在 `pnpm build` | [患者通道公网边界](../guides/deployment.md#患者通道公网边界) |
| 交互式文档门户 | `pnpm docs:build` | GitHub Actions 自动部署至 GitHub Pages |

## 禁止的共享方式

- 不在 `packages/core` 中用 `typeof window` 隐藏平台分支，不在 `packages/ui` 中引入医院业务概念或导入 `core`。
- 不复制 API response type 后用 TypeScript `as` 绕过 Zod schema 校验。
- 不让内置助手 UI 桥接直接读写 TanStack Query cache、绕过服务端权限或暴露 `Case Truth`。
- 不在前端为临床助手或工作台复制第二套后端 Command 状态机或会话真源。
