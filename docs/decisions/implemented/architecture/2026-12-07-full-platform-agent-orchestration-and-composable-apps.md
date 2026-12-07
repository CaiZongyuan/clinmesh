# Agent Note: 全平台智能体操控总线、可组合应用平台、统一 Platform Skills 与 OpenUI v2

Status: implemented

## Problem

ClinMesh 此前虽已建设临床工作台、数据工作室（`/data`）、临床科研（`/research`）、自定义应用（`/apps`）、持久计算引擎（`compute`）、统一医学检索（`retrieval`）与自动化调度（`automation`），但在内置临床助手（`Clinician Assistant`）与外部 `clinmesh` CLI 视角存在四类结构性割裂：

1. **跨空间控制与状态盲区**：全屏聊天（`/chat`）下的助手无法读取或跳转至数据工作室、临床科研、自定义应用或系统设置并携会话平滑接力至侧边抽屉，且 `presentationEnabled: false` 时连带隐藏了后端数据与科研领域工具。
2. **后端工具与 CLI 断层**：`compute`、`clinical-data`、`research radar/wiki`、`automation` 缺少完整内置助手工具或 CLI 命令组；延迟发现（`tool_search`）缺乏中文与领域路由能力。
3. **自定义应用（`/apps`）难以组合数据与科研能力**：语义分析查询局限于 7 个硬编码内置模型，无法查询任意 Zone 2 Data Catalog 资产；应用侧缺乏显式最小权限能力声明（`capabilities`）以及只读桥接 Data Studio / Research / Retrieval / Compute 的统一受控入口。
4. **Skills 与 Playbooks 双轨漂移、OpenUI 表达力受限**：`apps/cli/skills/` 仅覆盖 9 个 HIS 岗位 Skill，内置助手的 11 份 Playbook 散落在服务端代码中重复维护；OpenUI `cm-openui-v1` 缺少多页签、折叠面板、进度条、循证证据卡、饼图/环图、双轴图表与安全站内导航/预填追问能力。

## Decision

建立覆盖全平台四根支柱的统一智能体编排与可组合应用架构：

1. **Pillar 1 · 全平台 UI 操控总线与页面状态感知**：
   - 在 `@clinmesh/contracts/agent-sessions` 定义 `PlatformViewContext` 与 `UiOpenSpacePayload`；服务端挂载 `ui_get_platform_state` 与 `ui_open_space` Park/Signal 桥接工具，并在提示词注入前执行防注入清洗（`sanitizePromptToken`），同时将后端数据/科研/应用领域工具的挂载与 `presentationEnabled` 解耦。
   - 前端建立全局单例 UI Bridge 执行器（`ui-bridge-runner.ts` + `ui-bridge-presence.ts`），按 `requestId` 跨 surface 去重，支持 `/chat` → 目标空间抽屉接力（`pinnedSessionId` 防淘汰）与 `SegmentedControl` 页签回退切换，并在全部六大主空间实时上报 `platformView` 与消费深链目标载荷。
2. **Pillar 2 · 全平台后端工具矩阵、领域感知 `tool_search` 与平台 CLI**：
   - 经 `apps/server/src/runtime.ts` 与 `agent-runtime/ports.ts` 对称热装配 `compute`（6 工具，硬锁 `allowPublishOnVerify: false`、宿主机路径脱敏、`local-uv` 仅管理员经 `ClinicianApprovalSignal` 确认）、`clinical-data`（5 工具，双层剥离 CoT/Case Truth 与会话患者范围绑定）、`research radar/wiki`（6 工具，`exploratory-research-only` 防火墙）、`retrieval/automation`（补齐 `schedule_list/toggle`、`inbox_list/ack`）与 `data-studio`（补齐 `data_query_preview`、`data_list_sources`、`data_get_policy`、`explorer_generate_view.pushToExplorer`）。
   - 用 `platform-tool-search.ts` 提供领域直载（`domain` 枚举）与中英文 BM25 评分的 `tool_search`；在 `apps/cli` 新增 `apps`、`analytics`、`automation` 三个完整命令组。
3. **Pillar 3 · 可组合自定义应用平台（`/apps`）**：
   - 泛化 `analytics` 语义编译器与执行引擎支持 `datasetKey`（内置 7 模型或任意 Data Catalog `assetId@version`，保留原始大小写白名单列引号与 Policy Gateway / 路径隔离校验）。
   - 在 `AppManifest` 引入默认 fail-closed 的 `capabilities`（`analytics` / `research` / `retrieval` / `compute`），在 `applications` 新增 `POST /api/apps/v1/apps/:appId/platform/{analytics,research,retrieval,compute}` 四条只读组合代理端点（含检索 PHI 清洗、`exploratory-research-only` 标注、计算路径脱敏与模块未挂载时优雅返回 `503`），通过 `composition/applications-platform-bridges.ts` 保持 L4 模块零静态互导。
   - 新增 `dataset-explorer`、`research-evidence`、`retrieval-feed` 宿主原生区块、第 5 个官方组合应用模板 `app-builtin-cardiorenal-evidence-hub`，并升级 `@clinmesh/app-sdk`（`useDatasetQuery` / `useResearchData` / `useRetrievalSearch` / `useComputeJobs` / `openSpace` 与 6 个零依赖 UI 组件）及 SEP-1865 App Bridge 并发上限（`MAX_IN_FLIGHT = 8`）与 `AbortController` 生命周期清理。
4. **Pillar 4 · 15 份统一 Platform Skills 单一真相源与 OpenUI `cm-openui-v2`**：
   - `apps/cli/skills/` 扩展为 15 份统一 Skill（9 份既有 HIS Skill 补齐扩展 YAML Frontmatter 与 `<!-- surface:builtin-only -->` 区块 + 6 份全平台领域 Skill：`clinmesh-platform-orchestration`、`clinmesh-data-studio`、`clinmesh-research`、`clinmesh-compute`、`clinmesh-app-builder`、`clinmesh-openui` 及 4 份渐进参考文档）。
   - 服务端通过纯领域解析器（`platform-skill-parser.ts`）与磁盘加载器（`platform-skill-loader.ts`）构建 `PlatformSkillRegistry`，挂载 `list_platform_skills` / `read_platform_skill` 并在系统提示注入精简 Level 0 路由索引；既有 11 份 `read_clinical_playbook` 与 `/api/apps/v1/playbooks` 直接由该注册表投影，消除双份正文。
   - OpenUI 升级至 `cm-openui-v2`（100% 向后兼容 `cm-openui-v1`），新增 10 个原生组件（`Tabs`/`TabItem`、`Accordion`/`AccordionItem`、`Progress`、`KeyValue`、`List`、`EvidenceCard`、`NavButton`、`AskAssistantButton`）及 `pie`/`doughnut`/双 Y 轴/参考带图表；前后端共享词法 token 级纵深防线（阻断未解析尾随 token 与无 `@` 前缀受禁调用绕过）、行号/签名自愈诊断与安全动作上限（`<= 8`），`NavButton` 仅允许站内白名单路径、`AskAssistantButton` 仅预填输入框待医生审阅，且保持前端 `React.lazy` 独立异步拆包零主包泄漏。

## Alternatives considered

- **允许应用前端直接请求 `/api/research/*`、`/api/retrieval/*`、`/api/compute/*`**：被否决；直接放通会绕过应用级最小权限 `capabilities` 声明、无法统一实施检索去标识化与计算路径脱敏，且难以给 TSX 沙箱提供统一的 SEP-1865 App Bridge 协议。
- **在服务端硬编码第二份 Skill / Playbook 副本**：被否决；会导致内置助手与外部 CLI Agent 的规则持续漂移。改为以 `apps/cli/skills/` 为唯一真相源，并通过 `surface:builtin-only` / `surface:cli-only` 注释边界按运行面裁剪。
- **在 OpenUI 中放通 `Renderer.onAction` 通用宿主回调或允许 `AskAssistantButton` 自动发送消息**：被否决；通用回调会扩大安全面，自动发送可能诱发未经医生审阅的代理写入。改为保持 `onAction` 锁死为空操作，仅经专用 React Context 提供严格复验后的站内导航与预填输入框回调。

## Consequences

- 内置临床助手可在全平台任意空间识别当前状态、跨空间接力协作、按领域发现后端工具并渐进式读取最新平台 Skills，同时不弱化既有硬黑名单（`auth.*`/`agent.*`）、`Clinical Risk Tier` 高危确认、`Case Truth` 硬隔离与 `exploratory-research-only` 临床防火墙。
- 自定义临床应用可安全组合任意 Zone 2 Data Catalog 数据集、探索性科研证据与本地指南检索，在缺省情况下保持只读 fail-closed，且在可选模块关闭时按 `platformAvailability` 优雅降级为 `503`。
- `apps/cli/tests/skill-commands.test.ts` 与 `apps/server/tests/openui-genui.test.ts` 将 15 份 Skills 的前置元数据、9 大平台 CLI 命令组、11 份 Playbook 投影以及 `clinmesh-openui` 中所有正反例模板纳入自动防漂移门禁。
