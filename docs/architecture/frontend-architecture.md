# 前端架构

本文拥有 ClinMesh Web 工作台与共享前端包的代码归属、依赖拓扑、多空间壳层、状态所有权与阅片器渲染架构。系统业务与接口合同见[系统架构](../ARCHITECTURE.md)，视觉 Token 与组件规范见[临床 UI 设计合同](../DESIGN.md)。

当前交付的运行前端为基于 React 19 + Vite + `@ui-sdk/react` + Tailwind CSS 4 的单实例 Web 工作台（`apps/web`），交互式文档门户为基于 Rspress 的 `apps/docs`（复用 `@clinmesh/ui` 与 `@clinmesh/ontology`）。多端原生客户端不在当前交付范围，远期方向见[演进路线图](../ROADMAP.md)。

## 包拓扑与依赖方向

```text
apps/web    (Vite + React 19: shell/ + 14 features/*) ──+──> packages/ui              (@ui-sdk/react 原语 + 主题引擎)
                                                        ├──> packages/core            (无平台领域纯函数与 API client)
                                                        └──> packages/contracts       (Zod schema / DTO / Operation Catalog)

apps/server (Hono 模块化单体: kernel/ + 21 modules/*) ──+──> packages/contracts
                                                        ├──> packages/core
                                                        ├──> packages/data-foundation (统一数据底座与湖仓治理)
                                                        └──> packages/agent-mirage    (可选 Mirage 只读 VFS + 虚拟 CLI，懒加载)

apps/docs   (Rspress 交互式文档门户) ───────────────────+──> packages/ui              (真实 UI 组件复用)
                                                        ├──> packages/ontology        (自包含业务本体解析与校验)
                                                        └──> packages/contracts       (Operation Catalog 投影)

packages/core            ──> packages/contracts
packages/ontology        ──> packages/contracts
packages/data-foundation ──> packages/contracts (零 Mirage / Hono / React 依赖)
packages/agent-mirage    ──> packages/contracts + packages/data-foundation
```

依赖约束由基于 TypeScript AST 的 `pnpm verify:boundaries` 强制检查：

- `packages/contracts`：所有运行时共享的 wire 定义（Zod schema、DTO、HIS Operation Catalog、数据治理契约、Agent 能力清单与会话契约、语音契约、FHIR 辅助类型与错误码）。不得放入 React hook、fetch 实现、DOM 类型或平台配置。
- `packages/core`：无平台领域纯函数（临床风险评分、专病组套禁忌预筛、药事安全、剂量换算、影像／切片几何显示规则、Query key 规则与无平台 API client 基础）。禁止读取 DOM、`localStorage` 或 `process.env`。
- `packages/ui`：基于 `@ui-sdk/react` 与 `@ui-sdk/core` 的通用交互原语（24+ 项高密度临床与科研组件）、语义 Token 与外观主题引擎（`packages/ui/src/appearance/`）。不导入 `core`、`ontology`、`data-foundation` 或 `agent-mirage`，也不出现 Patient、Encounter、Medication 等医院业务概念。
- `packages/ontology`：自包含的业务本体解析、跨模型引用校验与只读图谱查询包，供 `pnpm verify:ontology` 与 `apps/docs` 使用，不依赖服务端或数据库运行时。
- `packages/data-foundation`：独立数据治理底座（`clinmesh.asset.v1`/`contract.v1`/`pack.v1`、Data Catalog SQLite、`BlobStorePort`、Local/S3/R2/HF/HTTPS 分发、SQL on FHIR v2、可选 DuckLake 与外部 Recipe Runner 协议），仅依赖 `contracts` 与 Node 基础设施库，禁止导入 React、Hono、`ui`、`agent-mirage` 或 `apps/server`。
- `packages/agent-mirage`：可选 Mirage 只读 VFS 探索与虚拟 `clinmesh` CLI 适配包，建立在 `contracts` 与 `data-foundation` 之上，不反向侵入核心包或 Web 工作台。

## 应用职责

### Web（`apps/web`）

`apps/web` 是基于 React 19 与 Vite 的 SPA，承载十个医院岗位工作台及跨岗位一级应用空间，开发时将 `/api`（含 SSE 与 `/api/voice/stt` WebSocket）和 `/fhir` 代理至本地 Node.js Hono 服务。原平铺目录 `apps/web/src/app/` 已彻底退役并由边界门禁禁止回流，源码收敛为 `apps/web/src/shell/` 与 14 个按后端垂域对齐的 `apps/web/src/features/*` 模块（`outpatient`、`inpatient`、`diagnostics`、`pharmacy`、`billing-drg`、`cds`、`simulation`、`assistant`、`voice`、`settings`、`data-governance`、`applications`、`data-studio`、`research`）：

- **多空间应用壳层与导航（`apps/web/src/shell/`）**：`workspace-shell.tsx` 与 `app-rail.tsx` 提供常驻左侧主导航轨（图标轨 / 展开 / 专注隐藏）与统一 `AppShellCard` 浮卡壳层，连接**六大主空间**——临床工作台（`Alt+1`）、全屏聊天（`/chat`，`Alt+2`）、个人智能体（`/agents`，`Alt+3`）、临床科研工作室（`/research`，`Alt+4`）、自定义临床应用（`/apps`，`Alt+5`）与第 6 空间数据工作室（`/data`，`Alt+6`），以及底部设置中心（`/settings`），配顶部 `2px` `NavigationProgress`、`space-navigation-store.ts` 路径记忆与全局 `Ctrl+K` `command-palette.tsx`；暂不单开 `/sim` 一级主空间（详见[多空间导航轨与主题引擎决策](../decisions/implemented/architecture/2026-11-28-app-shell-rail-and-appearance-system.md)、[智能体原生应用平台决策](../decisions/implemented/architecture/2026-12-03-agent-native-application-platform.md)与[数据工作室、虚拟患者与科研平台决策](../decisions/implemented/architecture/2026-12-06-data-research-platform-architecture.md)）。
- **数据工作室与懒加载四引擎探索台（`features/data-studio/`）**：`/data`（`DataStudioWorkspace`）提供 6 个子页签——资产总览与目录（含 Policy `advisory` / `strict` 切换）、5 模态数据源接入、虚拟患者与合成数据（复用 `VirtualPatientStudio` 槽位）、临床数据导出（`Patient Record Snapshot` / `Collaboration Trajectory`）、多引擎数据探索对比（Explorer）以及数据画像与本地 `Compute Job` 监控。Explorer 通过 `React.lazy` 独立拆包挂载 4 套平级适配器（Chart.js 基线 / Vega-Lite / Perspective / Mosaic）与性能对比栏，确保默认临床工作台主包加载 **0 KiB** Vega-Lite / Perspective / Mosaic 代码且全仓 **0 KiB** DuckDB-Wasm。
- **科研工作室与临床协作评测工作台（`features/research/` + `features/simulation/`）**：`/research`（`ResearchIntelligenceWorkspace`）聚合外部免费学术源与本地 58 份离线医学指南全文检索、研究专题追踪、带 `exploratory-research-only` 防火墙标识的 `Evidence Record` / `LLM Wiki`、科研课题可行性、两层 `Independent Verifier` 验证与不可变 `Research Bundle` 审阅抽屉（支持只读转译至 `/apps` 草稿与 Open Artifact）；管理员 `/scenario-data`（`ScenarioDataWorkspace`）集中呈现合成患者库、三段式 `VirtualPatientStudio` 与三组人机协作评测及受控 Skill 回归门禁（`ClinicalBenchmarkStudio`）。
- **模块装配与离仓分发设置（`features/settings/` + `features/data-governance/`）**：设置中心提供 `modulesAndPacks`（展示 21 个后端模块依赖拓扑，执行诚实开关契约——`core`/`domain` 模块锁定 ON，已接入 `ModuleHost` 的 8 个 `optional` 模块 `drg-cn` / `voice` / `fhir-interop` / `lakehouse` / `agent-mirage` / `applications` / `compute` / `research` 可切换，支持实时关闭依赖链校验、待重启横幅、受管运行器一键安全重启 `exit code 75`、启动失败 `last-known-good` 回滚告警以及声明式数据包按新 `Epoch` 热切换）与 `artifactRemotes`（配置 Local / S3(R2) / Hugging Face / 只读 HTTPS 远端、执行 `clinmesh.pack.v1` 推送拉取与 fail-closed 可见性守卫）。
- **内置临床助手与 UI 桥接（`features/assistant/` + `shell/ui-agent-bridge.ts`）**：`clinician-assistant-sidebar.tsx` 消费 `/api/agents/*` SSE 流与审批接口，`ui-agent-bridge.ts` 将服务端挂起的 UI 动作经 `@ui-sdk/react` 映射到工作台控件，并由 `agent-presence-overlay.tsx` 渲染可开关的非阻塞执行视觉反馈。
- **内置语音交互（`features/voice/`）**：封装 16 kHz PCM 采音、阿里云百炼 Paraformer 实时 STT WebSocket 客户端、Sambert WAV 播放与浏览器 Web Speech 自动回退，接入患者问诊栏（`consultation-voice-bar.tsx`）与助手输入栏（`assistant-voice-dictate-button.tsx`）。
- **HTTP 适配与错误恢复（`shell/api-client.ts`）**：Web HTTP adapter 为 fetch、完整响应体读取和 schema 校验设置 30 秒统一期限，将网络、超时、取消、非 JSON 与 schema 失配转换为 `ApiClientError`。岗位页面只从受控错误 code 与 conflict 字段生成本地化反馈；住院与批量写入遵循[绑定原意图的恢复](../decisions/implemented/bug-fix/2026-10-20-inpatient-command-intent-recovery.md)，根 Error Boundary 捕获渲染异常而不自动重放写请求。

### Server（`apps/server`）

`apps/server` 是运行于 Node.js 的 Hono 模块化单体后端应用，由薄 `src/kernel/` 与 L1–L4 共 21 个规范模块（`src/modules/*`）组成，经 `ModuleHost` 按 `.data/runtime-assembly.json` 拓扑装配，提供 HTTP/FHIR/SSE/WebSocket adapter、鉴权、共享 Command、`pi-durable` 助手运行时、数据治理与 Policy Gateway / 装配 API、L3 共享 `analytics` 网关与 `clinical-data` 投影 API、自定义临床应用平台与可选本地 `compute` / `research` / 语音代理 / 湖仓 / Mirage 探索、SQLite adapter 以及生产构建中的 Web 静态资源 fallback。单实例运行与持久化约束分别见[部署拓扑与单实例约束](system.md#部署拓扑与单实例约束)与[存储与事务](storage.md)。

### 交互式文档门户（`apps/docs`）

`apps/docs` 使用 Rspress 构建公开静态文档门户，按 `apps/docs/public-manifest.ts` 白名单投影仓库 Markdown、门诊业务本体切片与素材，直接复用 `@clinmesh/ui` 组件与 `@clinmesh/ontology` 查询层呈现本体图谱浏览器与纯前端确定性 `ActionPlayground`（不连接真实后端、数据库或外部模型，取舍见[交互式文档门户与本体决策](../decisions/implemented/architecture/2026-11-29-interactive-docs-ontology-portal.md)）。

## 阅片器

放射检查与病理切片的阅片器位于 `apps/web/src/features/diagnostics/imaging/`，通过 `React.lazy` 按展开懒加载，避免 Node 纯测试环境导入浏览器 DOM 依赖。

阅片器由外壳和渲染引擎组成。外壳负责序列导航、全屏与返回、像素不可用时的提示，以及把“首次有图像成功显示”通知给调用方；调用方用它决定是否开放确认已阅。调用方只提供检查的读取描述和一个按相对路径读取像素块的函数，不知道序列如何组织像素；阅片器不知道检查来自门诊申请、住院检查还是管理员复核预览。

`apps/web/src/features/diagnostics/imaging/imaging-engines.ts` 为每种序列 `kind` 登记一个条目：渲染引擎、引擎自己声明的像素块位置到相对读取路径的转换，以及外壳工具栏中的序列摘要。新增像素组织方式时，在契约中增加 `kind`，实现引擎并登记条目，外壳与业务页面不变。

`frame-stack` 条目是灰度堆叠引擎，CT 与胸片共用，像素块路径为 `frames/{帧}/blocks/{块}`。它用 canvas 渲染，按帧读取并缓存像素：同一阅片器同时最多四个像素块请求，解码缓存不超过 64 MiB 并按最久未用淘汰；换帧、切换序列或切换病例时取消未完成的请求，迟到的结果不会显示，读取失败时可重试。支持滚轮与方向键连续翻片（滚轮使用非被动监听，不带动外层容器滚动）、缩放平移、CT 窗位预设（肺窗、纵隔窗、骨窗）、拖动调窗、胸片灰度反相和复位。显示正确性分两段负责：摄取时由服务端 `dicom-canonical.ts` 规范为 HU、放射学方向与默认窗；显示时由 `@clinmesh/core/imaging-display` 纯函数计算窗宽窗位、反相与视口适配。

`tiled-pyramid` 条目是 RGB 分层瓦片引擎，病理切片使用，瓦片路径为 `levels/{层级}/tiles/{列}/{行}`，第 0 层是最高分辨率。平移、连续缩放、导航小图和瓦片调度由 OpenSeadragon（BSD-3-Clause）完成，用二维 canvas 绘制；OpenSeadragon 不按 URL 读取任何内容，所有瓦片均经外壳读取函数解码后绘制并释放，主视图与导航小图合计同时最多六个瓦片请求，主视图解码缓存不超过 64 MiB，不应用切片 ICC profile 并在页面注明未做颜色管理。切片金字塔几何与倍率规则由 `@clinmesh/core/imaging-pyramid` 纯函数提供，最高显示 20×，引擎选型依据与实测见 [病理切片阅片引擎决策](../decisions/implemented/architecture/2026-10-02-slide-pyramid-engine.md)。

## 状态所有权

- **TanStack Query** 是服务端状态的唯一客户端缓存；Command 成功后精确失效相关 Query，并结合聚焦刷新和短间隔轮询同步跨岗位状态。
- **Zustand** 只保存纯客户端视图状态（队列收起、页签、空间路径记忆、按身份隔离的门诊／住院模式、外观与 Agent Presence 覆盖层瞬时态），绝不镜像服务端业务 payload。
- **未提交批量私稿与持久写意图** 保存在经结构校验的 `sessionStorage`，按账号、完整 Actor 上下文、患者与就诊隔离，退出登录时执行待清理阻断，详见[浏览器未提交私稿](storage.md#浏览器未提交私稿)与[连续办理与原回执恢复决策](../decisions/implemented/architecture/2026-11-10-clinical-batch-draft-and-receipt-recovery.md)。
- **临床助手会话流** 由服务端 `pi-durable` 持久保存并通过 SSE 推送权威快照，前端仅持有当前选中会话与输入框草稿，不建立第二份会话真源。
- 首诊与复诊提交时固定目标病例，导航仅在原工作台仍挂载且仍选中该病例时执行；会导航、支付、发药、退费或确认的流程一律等待服务端成功后再清理本地状态。

## 构建和发布

| 目标 | 构建入口 | 发布方式 |
| --- | --- | --- |
| Web + Server + CLI + 共享包 | `pnpm build` | 单实例 Node.js 构建与本地直跑 |
| 交互式文档门户 | `pnpm docs:build` | GitHub Actions 自动部署至 GitHub Pages |

## 禁止的共享方式

- 不在 `packages/core` 中用 `typeof window` 隐藏平台分支，不在 `packages/ui` 中引入医院业务概念或导入 `core`。
- 不复制 API response type 后用 TypeScript `as` 绕过 Zod schema 校验。
- 不让内置助手 UI 桥接直接读写 TanStack Query cache、绕过服务端权限或暴露 `Case Truth`。
- 不在前端为临床助手或工作台复制第二套后端 Command 状态机或会话真源。
