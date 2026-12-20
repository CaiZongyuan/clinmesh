# 演进路线图

> [!NOTE]
> 本文是 ClinMesh 仓库在[文档规则](AGENTS.md)“单一当前状态”约束下**唯一允许登记 `planned` 方向**的索引文档，与已实现能力严格隔离。当前已落地能力以[系统架构](ARCHITECTURE.md)与各详细 owner 文档为准；所有活动中的正式实施规格、验收标准与排期由 [GitHub Issue 规则](engineering/agents/issue-tracker.md)管理。

## 规划方向总览

| 方向 | 状态 | 核心目标与边界 | 关联追踪 |
| --- | --- | --- | --- |
| 交互式文档门户二期演进（双语、接口试玩与轨迹视图） | `planned` | 在一期多上下文词汇表、门诊纵向本体切片与 Rspress 交互门户基线之上，按需演进中英双语（i18n）、OpenAPI/Scalar 契约探索与 Agent Trace 可视化 | 延续 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618)（一期基线已落地见[架构决策 Note](decisions/implemented/architecture/2026-11-29-interactive-docs-ontology-portal.md)） |
| 全院业务本体横向扩展 | `planned` | 在门诊本体切片稳定后，按相同 `ontology-plus` 模型与独立绑定模式扩展住院与手术、处方医嘱与药事、医技检查、收费医保与 CHS-DRG 全院业务切片 | 依托 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618) 建立的本体规范 |
| 跨语言操作面投影与 2026 无状态渐进式 MCP | `planned` | 在已落地的双层模块化单体与 `hisOperationCatalog` 基线之上，将后端操作面进一步投影为跨语言 `OperationClient`、Agent-First CLI 省 Token 旗标与 3 元工具无状态渐进式 MCP（`2026-07-28`） | 延续[模块化单体与双轨包加载决策](decisions/implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)与[Agent 接入与能力边界](architecture/agent-integration.md) |
| 数据治理二期：LLM Wiki、知识图谱、LanceDB 与 Data Studio | `planned` | 在一期 `@clinmesh/data-foundation`、Data Catalog SQLite、可选 DuckLake 湖仓、`clinmesh.pack.v1` 离仓分发与可选 Mirage 只读 VFS 基线之上，演进 LLM Wiki、临床知识图谱、LanceDB 多模态 AI 检索、可视化 Data Studio 工作台以及 NHANES `.xpt` 可选 Python Recipe Runner 切片 | 延续[数据底座与黄金病例治理决策](decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md) |
| 临床助手原位协同与无感伴随深化 | `planned` | 在现有 `pi-durable` + `@ui-sdk/react` 执行闭环上演进后端持久化 `Clinical Changeset` 提案流、多目标执行绑定、后台事件前推预消化与场景自适应三栏临床工作面 | 延续[双轨高危审批决策](decisions/implemented/architecture/2026-11-30-clinician-assistant-approval-and-risk-tier.md)与[对话流式动效与轻量 GenUI 架构决策](decisions/implemented/architecture/2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts.md) |
| 跨时间纵向临床闭环、可切片进院装配与编译期专病算子扩展 | `planned` | 在模块化单体与专病平台一期基线上演进两轴运行切片（`capabilityScope × worldMode`）、消费者驱动窄端口、`Diagnostic Closure` 检查责任闭环、院后随访 `Care Plan`、患者 H5 真实任务首屏 JS 预算（gzip 后 ≤ 1 MB，即 1,000,000 B）、`Care Team` 跨阶段交接、`ClinicalOperatorRegistry` 编译期纯函数算子注册表及院内手册离线萃取流水线 | [患者通道首屏与包边界](https://github.com/CaiZongyuan/clinmesh/issues/943)，延续[全量模块自装配与切片运行决策](decisions/implemented/architecture/2026-12-08-full-module-self-assembly-and-slice-runtime.md)与[预设启动矩阵与放开真实世界启动决策](decisions/implemented/architecture/2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md) |
| 全球化与多地域医院配置包 | `planned` | 在声明式 `Hospital Configuration Pack` 与外部 `health-reference-data` 契约之上，进一步参数化多币种精度、多语种病历模板与地域医保规则，支撑国内外多地域医院场景对比 | 待立项（`planned`） |
| 标准化临床智能体评测基准与无头 Runner | `planned` | 建立独立于日常工作台的 `Evaluation Subject` 无头同源评测 Runner、分层专病病例包与可复现过程／结果评分框架，并严格保持 `Reveal Policy` 与 `Case Truth` 单向隔离 | [Issue #553](https://github.com/CaiZongyuan/clinmesh/issues/553)、[专病蓝图调研](research/2026-11-10-disease-specific-agent-blueprint.md) |
| 多端形态与 IM 协同远期扩展 | `planned` | 在核心 Web 工作台、本体套件与双门面操作契约稳定后，再按需评估原生移动查房端、桌面打包或企业 IM 临床协同入口；不在单端合同未收敛前复制第二套界面 | 待立项（`planned`） |

## 路线图与正式规格的边界

- 本页只维护方向级 `planned` 索引，不替代单个纵向切片的实施设计或验收标准。
- 进入实施阶段的任何能力必须先按[GitHub Issue 规则](engineering/agents/issue-tracker.md)建立正式 spec Issue（或父子票），不可逆架构取舍须按 [Agent Notes](decisions/README.md) 记录决策理由。
- 某项能力交付合入主干后，从本页移出并转由[系统架构](ARCHITECTURE.md)、[医院业务全景](BUSINESS.md)或[前端架构](architecture/frontend-architecture.md)等当前合同 owner 正式记录。
