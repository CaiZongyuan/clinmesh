# Agent Note: 可选 Open Artifact Harness 集成（9 大富编辑器与双向评论唤醒）

Status: implemented

## Problem

> 注：本记录关于 Open Artifact 静态驻留在 `agent-runtime` 与前后端常驻 `dependencies`、以及设置路由路径的表述，已由[可选插件迁出（协作画布／远端分发／影像阅片器）、临床科研并入湖仓、可删性与预设默认状态统一](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)与[8 项部署策略、服务端加密凭据存储与能力矩阵扩展](2026-12-08-deployment-policy-and-encrypted-credentials.md)部分更新：协作画布已迁出为独立可删的 L4 可选插件 `collaboration-canvas`（服务端 `@open-artifact/*` 转为 `optionalDependencies` 按需加载，禁用路由前缀 `/api/open-artifact` 返回 `503 MODULE_DISABLED`，未安装时启用返回 `PLUGIN_NOT_INSTALLED`，设置主入口为 `/settings/developer/canvas`，启用与写库／导出受 `deploymentPolicy` 的 `plugin-write-business-db` 与 `local-file-export` 守卫）。本记录确立的默认关闭、路径监禁文件工具、双向评论唤醒、`embedOrigins` 白名单与严禁写入真实患者隐私边界继续有效。

ClinMesh 已内置面向临床只读展示的轻量 Generative UI（`show_widget`）与单文件 SQLite Artifacts（`html` / `svg` / `markdown` / `code`），可满足门诊与个人分析的基础图表和文档需求。但用户在个人智能体空间（`/agents`）与全屏聊天空间（`/chat`）中，还希望直接由助手创建、在界面中就地编辑、批注回传并导出多格式文件（PPTX、XLSX、Word、PDF、PNG、MP4）的富编辑器产物（Slides、Sheets、Docs、Data、Whiteboard、Design、Design System、Motion、Page）。

若在 ClinMesh 仓内从零重写 9 套富编辑器与多格式导出引擎维护成本极高；而若无条件强制拉起外部守护进程，又会破坏门诊／住院工作台的极速启动与临床只读安全边界。

## Decision

采用 **L3/L4 可选 Harness Adapter** 架构，通过官方 `@open-artifact/harness-kit@0.18.0`、`@open-artifact/protocol@0.18.0` 与 `@open-artifact/cli@0.18.0` 在 `apps/server` 与 `apps/web` 中按需集成 Open Artifact：

1. **默认关闭、严格作用域隔离**：
   - 新增持久化工作区开关 `ClinMeshOpenArtifactConfigDoc`（`enabled` 默认 `false`，`allowInClinicalDrawer` 默认 `false`，`allowRemoteTypes` 默认 `false`），用户可在「设置 → 开发者 → Open Artifact 工作室」（`/settings/developer/open-artifact`）或 `/agents` 空间一键开启。
   - 关闭时零进程启动、零工具挂载、零提示词开销；仅对开启该能力且 `presentationEnabled === true` 的 `Clinician Assistant` 会话开放，**永久禁止**向 `patient-agent` 暴露；默认不进入门诊／住院右侧抽屉以保障临床极速响应。
2. **原生工具 + 路径监禁（Path-Jailed）产物文件工具**：
   - [`open-artifact-service.ts`](../../../../apps/server/src/modules/collaboration-canvas/application/open-artifact-service.ts) 以 `harness: 'clinmesh'` 连接本地 `open-artifact daemon`（优先发现内置 `@open-artifact/cli` 运行时或自定义 `OPEN_ARTIFACT_DAEMON_BIN`）。
   - [`open-artifact-tools.ts`](../../../../apps/server/src/modules/collaboration-canvas/domain/open-artifact-tools.ts) 向开启会话挂载 3 个官方工具（`Artifact`、`ArtifactData`、`ArtifactComments`），每次调用绑定 `{ session, workspace }` 并提取核验回执投影为 `type: 'open-artifact'` 消息块；同时补充 3 个严格路径监禁的工具（`oa_list_files`、`oa_read_file`、`oa_write_file`），使用 `realpath` 与大小写无关前缀校验，**仅允许**在 daemon 登记的产物 `<root>` 目录内读写（拦截 `..`、越界符号链接、`_blobs/`、`_agent/`、`.artifact.json` 及 `> 1 MiB` 文件）并在写入后自动通知 `harness.wrote(...)`，以及只读读取已安装 `@open-artifact/cli` 的 `SKILL.md` / `reference/*.md` 规范。绝不暴露 ClinMesh 仓库源码、SQLite 数据库或密钥。
3. **双向评论唤醒（Wake）与嵌入安全**：
   - [`agent-session-service.ts`](../../../../apps/server/src/modules/agent-runtime/application/agent-session-service.ts) 实现 `handleOpenArtifactWake` 回调：仅 `source.from.kind === 'owner'` 的页面评论／请求直接转化为拥有该产物的 `pi-durable` 会话用户轮次（运行中 `steer` 返回 `delivered`、空闲且有可用模型路由时自动续聊返回 `resumed`、无服务端可用模型密钥时写入 `ClinMeshOpenArtifactPendingWakesDoc` 并返回 `drafted` 供 `/chat` 一键发送或忽略）；外部协作来源统一加注只读隔离前缀，绝不视为医生本人授权指令。
   - [`routes.ts`](../../../../apps/server/src/modules/collaboration-canvas/http/routes.ts) 代理 daemon Library API（`/api/open-artifact/*`）与 SSE 事件流（`/api/open-artifact/events`），daemon bearer token 仅留存服务端、永不下发浏览器；通过 `embedOrigins()` 与 `embed/origins` 事件维护动态源白名单（支持精确起源及 `http://*.frame.localhost:<port>` 通配模式）。
   - 前端 [`open-artifact-frame.tsx`](../../../../apps/web/src/plugins/collaboration-canvas/open-artifact-frame.tsx) 使用 `@open-artifact/harness-kit/embed` 的 `embedArtifact` 在 `/chat` 右侧分屏面板嵌入官方 Shell 页面，挂载前强制校验目标源属于 `embedOrigins` 白名单、实时同步亮／暗色主题并监听未保存离开警告与 `onNewSession` / `onOpenSession`。
4. **多入口闭环**：
   - `/chat` 支持对话卡片 `OpenArtifactCard`、`/open-artifact <type>` 快捷启动、`host.open` 自动分屏展开（与内置 `ArtifactPanel` 互斥共享右侧分屏）及待发批注横幅；临床抽屉侧栏展示轻卡片并提供一键跳入 `/chat` 编辑。
   - `/agents` 新增「Open Artifact 工作室」页签，提供守护进程启停控制、9 大类型一键新建卡片与本机产物库（缩略图代理、置顶、删除、跳回 `/chat` 继续编辑）。
   - `/settings/developer/open-artifact` 提供策略开关、守护进程启停／重启、内嵌运行时诊断与 `embedOrigins` 白名单展示。

## Alternatives considered

- **在 ClinMesh 内自行从零开发 9 套富编辑器（Slides / Sheets / Docs / Whiteboard / Motion 等）**：工程量巨大，难以在短期内达到公式引擎、PPTX/XLSX/Word/MP4 导出与画布编辑的成熟度。
- **直接让临床助手开放通用 `read_file` / `write_file` / `bash` 工具**：严重破坏 ClinMesh 临床最小权限与零任意文件访问红线，必须使用仅限定于 daemon 产物根目录的路径监禁工具。
- **浏览器直接连接 `127.0.0.1:<port>` 读写 Library API**：会暴露 daemon bearer token 并放行任意回环地址；改由 Hono 服务端代理 Library API 与维护 `embedOrigins` 白名单更安全。

## Consequences

- **外部守护进程与隔离边界**：`@open-artifact/cli` 为可选本机外部守护进程，其生成的产物保存在本机 Open Artifact 目录，不纳入 ClinMesh SQLite 事务、Epoch 重置与病例级强隔离；设置页与工作室页签均显式提示严禁写入真实患者隐私或密钥，且默认关闭临床抽屉接入。
- **依赖口径与部分取代关系**：因服务端与前端代码静态导入 `@open-artifact/harness-kit` 与 `@open-artifact/protocol`，`apps/server/package.json`（`@open-artifact/cli`、`@open-artifact/harness-kit`、`@open-artifact/protocol`）与 `apps/web/package.json`（`@open-artifact/harness-kit`）将其声明为 `dependencies`，外部守护进程与二进制运行时默认关闭、按需启动并在未启用或运行时缺失时优雅降级、保持零临床抽屉开销；本决策部分取代 [对话流式动效底座、分入口能力隔离与轻量 Generative UI / Artifacts 架构](2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts.md) 对 Open Artifact 服务端依赖的约束，同时保留其内置轻量 Widget / SQLite Artifact 的全部单向只读边界。
- **测试验证**：服务端假 daemon 集成测试（`open-artifact-integration.test.ts`）覆盖默认零开销、抽屉／患者代理隔离、路径监禁越界拦截、双向评论 `resumed`/`drafted` 唤醒与 token 零泄露；真实本机 `@open-artifact/cli@0.18.0` daemon 冒烟实测拉起全部 9 种内置类型、创建并打开 Docs 与 Slides 产物且 `harness.wrote` 成功回执；前端单测覆盖 `embedOrigins` 拦截、设置页与 `/agents` 9 大类型工作室入口。
- **生命周期清理**：`AgentSessionService.close()` 与 `runtime.close()` 同步关闭 Harness 连接，保证测试与开发服务退出不残留悬挂 WebSocket 句柄。
