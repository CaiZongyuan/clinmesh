# 演进路线图

> [!NOTE]
> 本文是 ClinMesh 仓库在[文档规则](AGENTS.md)“单一当前状态”约束下**唯一允许登记 `planned` 方向**的索引文档，与已实现能力严格隔离。当前已落地能力以[系统架构](ARCHITECTURE.md)与各详细 owner 文档为准；所有活动中的正式实施规格、验收标准与排期由 [GitHub Issue 规则](engineering/agents/issue-tracker.md)管理。

## 规划方向总览

| 方向 | 状态 | 核心目标与边界 | 关联追踪 |
| --- | --- | --- | --- |
| 交互式文档门户二期演进（双语、接口试玩与轨迹视图） | `planned` | 在一期多上下文词汇表、门诊纵向本体切片与 Rspress 交互门户基线之上，按需演进中英双语（i18n）、OpenAPI/Scalar 契约探索与 Agent Trace 可视化 | 延续 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618)（一期基线已落地见[架构决策 Note](decisions/implemented/architecture/2026-11-29-interactive-docs-ontology-portal.md)） |
| 全院业务本体横向扩展 | `planned` | 在门诊本体切片稳定后，按相同 `ontology-plus` 模型与独立绑定模式扩展住院与手术、处方医嘱与药事、医技检查、收费医保与 CHS-DRG 全院业务切片 | 依托 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618) 建立的本体规范 |
| 跨语言操作面投影与 2026 无状态渐进式 MCP | `planned` | 在已落地的双层模块化单体与 `hisOperationCatalog` 基线之上，将后端操作面进一步投影为跨语言 `OperationClient`、Agent-First CLI 省 Token 旗标与 3 元工具无状态渐进式 MCP（`2026-07-28`） | 延续[模块化单体与双轨包加载决策](decisions/implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)、[后端操作面提案 Note](decisions/proposed/architecture/2026-11-28-backend-operation-projections-and-progressive-guidance.md) |
| 数据治理二期：Data Studio、务实 Policy Gateway、双临床格式与虚拟患者管理台 | `planned` | 在一期 `@clinmesh/data-foundation` 与 Data Catalog 基线之上，修复专病队列真实性、落地 `Data Usage Policy` 网关、双核心临床格式（`Patient Record Snapshot` / `Collaboration Trajectory`）、真实公开数据摄取、`/data` Data Studio 与三段式虚拟患者管理工作台，并按需演进 `LLM Wiki` 与检索层 | 延续[数据底座与黄金病例治理决策](decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)、[数据工作室与科研平台提案 Note](decisions/proposed/architecture/2026-12-06-data-research-platform-architecture.md) |
| 共享分析网关与三引擎实测对比（Vega-Lite / Perspective / Mosaic） | `planned` | 从 `applications` 抽离 L3 `analytics` 模块并拆分 DuckDB 交互只读与批处理写通道，在 `/data` Explorer 以 `React.lazy` 懒加载接入 Vega-Lite、Perspective Virtual Server 与单快照只读沙箱 Mosaic 进行真实使用对比后定型（保持默认 HIS 零增量、不引入 Marimo Server 与 DuckDB-Wasm） | 延续[智能体原生应用平台决策](decisions/implemented/architecture/2026-12-03-agent-native-application-platform.md)、[数据工作室与科研平台提案 Note](decisions/proposed/architecture/2026-12-06-data-research-platform-architecture.md)、[Issue #650](https://github.com/CaiZongyuan/clinmesh/issues/650) |
| Agent 原生科研工作室、统一计算运行时与远程 GPU 训练 | `planned` | 升级 `/research` 为融合免费官方学术 API（及可选 Firecrawl Local HTTP / IBM Docling）与 58 份离线指南的论文与指南情报台（与临床知识硬隔离），并建设 L4 可选 `compute`（`uv`/Python + 可选 SSH/OCI GPU）、跨 `Epoch` 不可变 `Research Bundle` 与两层 `Independent Verifier` | [数据工作室与科研平台提案 Note](decisions/proposed/architecture/2026-12-06-data-research-platform-architecture.md) |
| 临床助手原位协同与无感伴随深化 | `planned` | 在现有 `pi-durable` + `@ui-sdk/react` 执行闭环上进一步深化 L0/L1/L2 渐进前端上下文、冲突手改保护与受控 `Ambient Trigger` 事件触发 | [Clinician Assistant 协作提案 Note](decisions/proposed/architecture/2026-11-28-clinician-assistant-ui-sdk-park-bridge.md) |
| 全球化与多地域医院配置包 | `planned` | 在声明式 `Hospital Configuration Pack` 与外部 `health-reference-data` 契约之上，进一步参数化多币种精度、多语种病历模板与地域医保规则，支撑国内外多地域医院场景对比 | 待立项（`planned`） |
| 标准化临床智能体评测基准与无头 Runner | `planned` | 建立独立于日常工作台的 `Evaluation Subject` 无头同源评测 Runner、分层专病病例包与可复现过程／结果评分框架，并严格保持 `Reveal Policy` 与 `Case Truth` 单向隔离 | [Issue #553](https://github.com/CaiZongyuan/clinmesh/issues/553)、[专病蓝图调研](research/2026-11-10-disease-specific-agent-blueprint.md) |
| 多端形态、Electron 原生桌面端与 IM 协同远期扩展 | `planned` | 在核心 Web 工作台、本体套件与双门面操作契约稳定后，按需交付复用本地 Hono + SQLite + DuckDB Neo 的 Electron 原生桌面端（零 DuckDB-Wasm）以及移动查房或企业 IM 临床协同入口；不在单端合同未收敛前复制第二套界面 | [数据工作室与科研平台提案 Note](decisions/proposed/architecture/2026-12-06-data-research-platform-architecture.md) |

## 路线图与正式规格的边界

- 本页只维护方向级 `planned` 索引，不替代单个纵向切片的实施设计或验收标准。
- 进入实施阶段的任何能力必须先按[GitHub Issue 规则](engineering/agents/issue-tracker.md)建立正式 spec Issue（或父子票），不可逆架构取舍须按 [Agent Notes](decisions/README.md) 记录决策理由。
- 某项能力交付合入主干后，从本页移出并转由[系统架构](ARCHITECTURE.md)、[医院业务全景](BUSINESS.md)或[前端架构](architecture/frontend-architecture.md)等当前合同 owner 正式记录。
