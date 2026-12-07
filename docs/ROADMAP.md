# 演进路线图

> [!NOTE]
> 本文是 ClinMesh 仓库在[文档规则](AGENTS.md)“单一当前状态”约束下**唯一允许登记 `planned` 方向**的索引文档，与已实现能力严格隔离。当前已落地能力以[系统架构](ARCHITECTURE.md)与各详细 owner 文档为准；所有活动中的正式实施规格、验收标准与排期由 [GitHub Issue 规则](engineering/agents/issue-tracker.md)管理。

## 规划方向总览

| 方向 | 状态 | 核心目标与边界 | 关联追踪 |
| --- | --- | --- | --- |
| 交互式文档门户二期演进（双语、接口试玩与轨迹视图） | `planned` | 在一期多上下文词汇表、门诊纵向本体切片与 Rspress 交互门户基线之上，按需演进中英双语（i18n）、OpenAPI/Scalar 契约探索与 Agent Trace 可视化 | 延续 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618)（一期基线已落地见[架构决策 Note](decisions/implemented/architecture/2026-11-29-interactive-docs-ontology-portal.md)） |
| 全院业务本体横向扩展 | `planned` | 在门诊本体切片稳定后，按相同 `ontology-plus` 模型与独立绑定模式扩展住院与手术、处方医嘱与药事、医技检查、收费医保与 CHS-DRG 全院业务切片 | 依托 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618) 建立的本体规范 |
| 跨语言操作面投影与 2026 无状态渐进式 MCP | `planned` | 在已落地的双层模块化单体与 `hisOperationCatalog` 基线之上，将后端操作面进一步投影为跨语言 `OperationClient`、Agent-First CLI 省 Token 旗标与 3 元工具无状态渐进式 MCP（`2026-07-28`） | 延续[模块化单体与双轨包加载决策](decisions/implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)、[后端操作面提案 Note](decisions/proposed/architecture/2026-11-28-backend-operation-projections-and-progressive-guidance.md) |
| 科研能力生态目录、精选科研 Skill Pack 与 RSI 闭环（二期） | `planned` | 在 `@clinmesh/retrieval` 与 `modules/automation` 落地之上，只读消费 `Sage-Med-Harness`（CC0-1.0）医学能力目录与关系图，按需适配精选科研 Skill Pack（Nature / K-Dense / Aipoch）、可选外部工具源（ToolUniverse / Asta MCP）、四阶诚实验证回执与基于真实任务反馈的 RSI 对比优化；同步按 `Data Ingestion Recipe` 补齐大体积离线医学术语包（RxNorm / LOINC / HPO / MONDO）与国家卫健委临床路径结构化 | 延续[检索引擎与自动化调度决策](decisions/implemented/architecture/2026-12-07-retrieval-radar-and-automation-engine.md) |
| 科研成果生产工作台：配图、EQUATOR 写作核验与专利交底（三期） | `planned` | 在科研文献沉淀、数据工作室与本地计算运行时稳定后，补齐可复现科研配图（Matplotlib / R / Bioicons 合规子集）、证据约束学术写作与 EQUATOR（CONSORT / STROBE / TRIPOD+AI / CLAIM）报告核验，以及研发成果技术交底书与免费专利现有技术检索工作流 | 延续[检索引擎与自动化调度决策](decisions/implemented/architecture/2026-12-07-retrieval-radar-and-automation-engine.md) |
| 远程 SSH/OCI GPU 算力扩展与受控模型训练（M7） | `planned` | 在已落地的本地 `compute` 运行时（`trusted-sql` / `local-uv` / `container-isolated`）、科研工作室、两层 `Independent Verifier` 与不可变 `Research Bundle` 基线之上，扩展 `SshOciProvider` 远程 SSH/OCI GPU 断线可恢复训练作业、`Model Asset` 远端回收与受控自动实验编排（保持测试集硬隔离） | 延续[数据工作室、虚拟患者与科研平台决策](decisions/implemented/architecture/2026-12-06-data-research-platform-architecture.md) |
| 临床助手原位协同与无感伴随深化 | `planned` | 在现有 `pi-durable` + `@ui-sdk/react` 执行闭环上进一步深化 L0/L1/L2 渐进前端上下文、冲突手改保护与受控 `Ambient Trigger` 事件触发 | [Clinician Assistant 协作提案 Note](decisions/proposed/architecture/2026-11-28-clinician-assistant-ui-sdk-park-bridge.md) |
| 全球化与多地域医院配置包 | `planned` | 在声明式 `Hospital Configuration Pack` 与外部 `health-reference-data` 契约之上，进一步参数化多币种精度、多语种病历模板与地域医保规则，支撑国内外多地域医院场景对比 | 待立项（`planned`） |
| 多端形态、Electron 原生桌面端（M9）与 IM 协同远期扩展 | `planned` | 在核心 Web 工作台、本体套件与双门面操作契约稳定后，按需交付复用本地 Hono + SQLite + DuckDB Neo 的 Electron 原生桌面端封装（零 DuckDB-Wasm）以及移动查房或企业 IM 临床协同入口；不在单端合同未收敛前复制第二套界面 | [数据工作室、虚拟患者与科研平台决策](decisions/implemented/architecture/2026-12-06-data-research-platform-architecture.md) |

## 路线图与正式规格的边界

- 本页只维护方向级 `planned` 索引，不替代单个纵向切片的实施设计或验收标准。
- 进入实施阶段的任何能力必须先按[GitHub Issue 规则](engineering/agents/issue-tracker.md)建立正式 spec Issue（或父子票），不可逆架构取舍须按 [Agent Notes](decisions/README.md) 记录决策理由。
- 某项能力交付合入主干后，从本页移出并转由[系统架构](ARCHITECTURE.md)、[医院业务全景](BUSINESS.md)或[前端架构](architecture/frontend-architecture.md)等当前合同 owner 正式记录。
