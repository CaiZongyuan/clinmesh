# 项目介绍与架构概览

本文面向刚加入项目的同事，用一次阅读讲清 ClinMesh 是什么、能做什么、整体如何组织、核心流程如何运转，以及接下来该读哪份文档。这里只做摘要；每个结论的详细合同由链接指向的 owner 文档拥有，二者不一致时以 owner 和实现为准。

## ClinMesh 是什么

ClinMesh 是面向 Agent 的中国公立医院仿真 HIS（医院信息系统）。它用可重复、可审计的合成医院场景，让人类岗位和 Agent 在同一套业务内核上完成挂号、分诊、诊疗、检验检查、收费、医保、药房、住院和病案等真实院内交接，用于 Agent 评测、产品验证和医疗信息系统研究。

| 维度 | 说明 |
| --- | --- |
| 核心用户 | 扮演医院岗位的人类用户、在工作台内与医生原位协同的内置 `Clinician Assistant`、通过 CLI 执行受限任务的任务 Agent |
| 标准接口 | FHIR R5 `5.0.0`，只读互操作面：read、vread、instance history 和白名单 Search |
| 业务写入 | 只通过显式、受控的业务 Command，不开放通用 FHIR 写入或任意 CRUD |
| 病例数据 | 患者、就诊、费用等 HIS 数据全部为虚构或合成数据，不存储真实患者信息 |
| 影像与病理素材 | 阅片使用[影像素材清单](../data/imaging/README.md)与[病理切片素材清单](../data/pathology/README.md)登记的公开授权、已去标识像素；仓库 `data/` 只提交清单，像素留在本地 `.data/` 目录 |
| 外部依赖 | 医保、支付、LIS 等院内外围系统均为确定性模拟器，不连接真实平台；内置助手、患者对话与语音能力可按[部署指南](guides/deployment.md)配置模型与百炼密钥，开发与验收默认使用合成 Provider 与浏览器语音回退 |

ClinMesh 不是生产医院信息平台，也不是完整 FHIR Server。它不用于真实诊疗、真实结算或真实患者信息存储；明确不做的范围见[系统范围：明确不做](architecture/system.md#14-明确不做)。

## 能做什么

ClinMesh 以“岗位”组织功能。每个岗位登录后进入多空间 Web 工作台（默认落点为临床工作台，另设全屏聊天、个人智能体、临床科研与设置中心），只能看到和操作本岗位授权范围内的事实；合成账号及入口见[部署指南](guides/deployment.md)。

| 业务线 | 主要岗位 | 当前能力与合同 owner |
| --- | --- | --- |
| 仿真病例 | 管理员 | 准备固定 PCI 病例、五例心肾专病 `Authored Case Pack` 或外部导入的来源中性 `Golden Case` / `Case Pack`（`clinmesh.pack.v1`），在统一 Data Catalog 与声明式医院配置包（`Epoch` 版本冻结）下查看只读外部病历、编辑 `Patient Persona` 并启动门诊或住院 `Case Run`，见[仿真、病例与素材](architecture/simulation.md)与[数据架构与素材边界](DATA.md) |
| 普通门诊 | 挂号员、分诊护士、门诊医生、收费员、药师 | 一个 Encounter 贯穿挂号、分诊、语音／文字问诊、12 字段结构化病历签署、诊断、医技检查与处方；收费后药房发药完成本次场景，见[门诊业务流程](architecture/outpatient-workflows.md)与[处方、医嘱与药事](architecture/orders-and-pharmacy.md) |
| 检验检查 | 门诊医生、住院医生、病区护士、系统执行者 | 检验申请与按采血管合管送检、结构化报告；无像素心电／心超功能检查、胸片与胸部 CT 平扫阅片及乳腺切片病理会诊，见[检验、检查与报告](architecture/examinations-and-reports.md) |
| 住院与手术 | 登记员、病区护士、住院医生、病案人员 | 住院证与直接入院、分床转科、长临／PRN 医嘱校对与给药、手术六要素与知情同意、同台造影转 PCI、台内基数用药与耗材核实、出院结算清床、病案首页审核归档，见[住院与手术流程](architecture/inpatient-workflows.md) |
| 收费与医保 | 收费员 | 费用预览、成功／拒绝／结果未知三种支付结果、合并收款与逐分配原路退款、品规级甲乙丙混合处方医保待遇与结算后关联更正，见[收费、结算与医保](architecture/billing-and-insurance.md) |
| 临床决策与 DRG | 门诊医生、住院医生、病案人员、医保办 | 六项确定性临床风险算子、专病及术后医嘱组套预筛、离线指南专题核验与四关口双层事中质控见[临床决策支持与质控](architecture/clinical-decision-support.md)；按[运行时 DRG 规则启用](guides/deployment.md#运行时-drg-规则启用)配置后支持 CHS-DRG 3.0 预分组、归档冻结与医保办模拟核定，见[住院与手术流程](architecture/inpatient-workflows.md) |

跨流程路由与批量私稿／回执恢复见[临床业务流程](architecture/clinical-workflows.md)；按模块与装配切片速查全院能力及当前能力边界见 [Preview 功能地图](guides/feature-map.md)，十个职工岗位与患者端逐步操作见[十个职工岗位与患者操作手册](guides/role-playbooks.md)；固定 PCI 病例的完整跨岗位演示见 [PCI 黄金病例演示](guides/pci-demo.md)；业务全景与门诊本体切片导航见[医院业务全景](BUSINESS.md)。

## 使用入口与协作形态

多种入口共用同一个业务内核，区别只在于由谁操作，以及最终由谁对正式业务动作负责：

| 入口 | 谁在使用 | 正式业务动作由谁提交 |
| --- | --- | --- |
| `apps/web`（Web 医院工作台） | 人类岗位在多空间浏览器工作台（`shell/` + 11 个 `features/*`，含百炼语音问诊、外观主题引擎与模块/数据包设置）中操作 | 登录的人类 |
| 内置临床助手（`Clinician Assistant`） | 嵌入工作台右侧抽屉与全屏聊天，由服务端 `pi-durable` 驱动，经 `@ui-sdk/react` 原位导航、读屏、起草并调用授权工具；可选启用 `@clinmesh/agent-mirage` 只读 VFS 探索与虚拟 CLI | 高风险正式临床与财务提交挂起，由登录人类一键确认后提交 |
| `clinmesh` CLI（`apps/cli`） | 运维人员（含 `clinmesh data` 目录/Pack/远端推送拉取），或由外部 runner 注入单岗位短期授权的任务 Agent | CLI 调用者；Agent 只能执行其 Grant allowlist 中的 operation |

## 整体架构

ClinMesh 是运行在单个 Node.js 进程中的双层 TypeScript 模块化单体（6 个共享 `packages/*` + 服务端薄 `kernel/` 与 L1–L4 共 17 个规范模块）。Hono 同时提供 Web 静态资源、认证、业务 API、数据治理与装配 API、内置智能体会话 SSE、可选语音代理、可选 FHIR R5、可选 DuckLake 湖仓与可选 Mirage 探索接口；运行期业务事实持久化在单个 file-backed Operational SQLite，并配套 Data Catalog SQLite、按需可选 DuckLake Parquet 湖仓与 Local/S3(R2) Blob Store。

```text
Web 工作台 + 内置临床助手 ─┐
                          ├── /api/his/v1 · /api/sim/v1 · /api/data/v1 · /api/assembly/v1 · /api/agents/* · /fhir/R5 ──┐
clinmesh CLI ─────────────┘                                                                                            │
                                                                                                                       v
                                                                               apps/server（Hono，单进程 + ModuleHost 17 模块）
                                                                                                                       │
                                                                         薄 kernel：Identity / CommandExecutor / UnitOfWork /
                                                                         FhirRepository / InTransactionHooks / Outbox / Table Ownership
                                                                                                                       │
                                             ┌──────────────────────┬──────────────────────────────┬───────────────────┤
                                             v                      v                              v                   v
                                     FHIR Resource Store      HIS 领域表（一表一主）         持久 outbox        Data Catalog SQLite
                                             └──────── Operational SQLite ────────┘     → 模拟器/异步联动      可选 DuckLake / BlobStore

        只读参考与素材边界：Reference SQLite（疾病/药品/检验） · Guideline SQLite（58 份指南） · 本地影像与病理素材目录
```

理解这套架构的五个关键原则：

1. **多种入口，一个业务内核。** Web 工作台、内置临床助手和 `clinmesh` CLI 最终调用相同的 Query 与 Command handler。HTTP 路由、智能体工具和 CLI 都不复制状态机，也不直接写库。详见[多种 adapter、一个业务内核](architecture/system.md#32-多种-adapter一个业务内核)。
2. **标准接口与业务命令分层。** FHIR R5 只负责标准资源的读取、历史和白名单搜索，并且只声明实际实现的能力；挂号、签发、发药、支付等业务动作走显式 Command。详见 [FHIR 与 Command 合同](architecture/fhir-and-commands.md)。
3. **每类数据只有一个权威来源。** 资源能力注册表为每类数据声明所有权：`fhir-native` 以 FHIR JSON 为权威，`domain-native` 以领域表为权威并生成只读 FHIR 投影，`simulation-private` 只对仿真运行时可见。禁止同一事实被两边双向修改。详见[权威数据所有权](architecture/system.md#33-权威数据所有权)与[数据架构与素材边界](DATA.md)。
4. **每次写入都可恢复、可追溯。** Command 要求幂等键，修改既有事实还要求 expected version；同一事务内写入业务事实、审计、Action Trace 和 outbox。客户端遇到结果未知时按原幂等键查询 receipt，而不是直接重发。详见[存储与事务](architecture/storage.md)和[安全与可靠性](architecture/security-and-reliability.md)。
5. **仿真与语义解耦是一等公民。** Workspace／Epoch 隔离每次运行，不可变 `Synthetic Case Instance` 让每次重放面对同一病例，隐藏 `Case Truth` 不进入普通 HIS、FHIR 或智能体上下文；医院业务语义同步沉淀在解耦的 `Ontology Suite` 与独立 `Implementation Binding` 中。详见[仿真、病例与素材](architecture/simulation.md)与[医院业务全景](BUSINESS.md)。

当前交付单实例 Web + Server + CLI 与本地 SQLite，不支持多实例并发写或远程数据库；运行拓扑与数据库运维见[部署拓扑与单实例约束](architecture/system.md#部署拓扑与单实例约束)与[存储与事务](architecture/storage.md#database-operations)。

## Agent 集成设计

Agent 是 ClinMesh 的一等用户，但不拥有第二套业务内核。内置临床助手与任务 CLI 两条路径共享同一组安全底线：窄 schema、受信 context、幂等键、预期版本和完整审计，都不提供任意 URL、SQL、FHIR Bundle 或任意 method/path/body 写工具。

```text
内置临床助手（pi-durable + @ui-sdk/react）
  登录会话直连 /api/agents/*（SSE 推送状态快照 + POST 审批与 UI 桥接结果）
  黑名单默认放行（GET /api/agents/capabilities）：硬禁 auth.* / agent.* / hidden / secret
  按当前岗位延迟发现 hisOperationCatalog（tool_search + 临床宏 + 默认关闭的可选只读代码执行）
  前端 UI 桥接（ui_read/navigate/stage/act/undo）+ Agent Presence 特效层
  高危正式提交自动 Park 挂起 ─> 医生一键审阅确认 ─> 共享 CommandExecutor 留痕提交

任务 Agent（clinmesh CLI）
  管理员签发 Capability Grant：单一岗位、单一 Scenario Run、显式 operation allowlist、真实过期时间
  CLI 命令树由 hisOperationCatalog 生成 ─> HTTP/FHIR API ─> 同一 Query／Command
  写入必须带幂等键；结果未知时用原 operation ID 与原 key 查询 receipt
```

- **内置临床助手** 由服务端 `pi-durable` 持久化驱动，集成 Context Inspector、本地 CLI 模型发现（`pi`/`claude`/`codex`）、Side Chat、`@` 临床实体引用、临床记忆与开发反思闭环；高风险提交必须经登录人类审批确认。详见 [Agent 接入与能力边界](architecture/agent-integration.md)与[临床助手能力与协作指南](guides/agent-capabilities.md)。
- **任务 Agent** 通过 CLI 行动，只能使用 Grant 中的单一岗位；跨岗位流程由 runner 签发多个 Grant，不能在一个 token 内切换岗位。[`apps/cli/skills/`](../apps/cli/skills) 下的九个运行时 Skills 按岗位说明意图路由和恢复方法，命令示例由测试保证与真实 Catalog 一致。详见 [Agent CLI 与 Operation Catalog](architecture/agent-integration.md#77-agent-cli-与-operation-catalog)。

病历、备注、术语和工具结果都视为不可信数据，不能改变权限、岗位或 Command 状态机；Agent 结果不包含密钥或仿真私有事实。

## 核心流程

本节从三个角度串起系统：患者在医院中如何流转、一次写入在系统内如何处理、一项需求如何从提出走到合并。

### 医院业务流程

每一步由对应岗位在自己的工作台完成，岗位之间通过持久的业务事实交接，而不是共享页面状态。

**普通门诊**：一个 Encounter 贯穿挂号到复诊；医生完诊与发药完成本次场景是两件独立的事。

```text
管理员   准备合成病例与模板／编辑 Patient Persona（绑定隐藏 Case Truth）
挂号员   挂号：同时创建 Registration、Encounter、候诊 Task、Account 和挂号费用
分诊护士 录入生命体征，送入医生候诊
门诊医生 问诊（文字／语音）→ 首版 12 字段病历电子签名 → 确认主诊断 → 开检验检查申请
收费员   检查费用预览 → 支付（成功／拒绝／结果未知）
LIS/技师 经持久 outbox 受理、执行并签发结构化报告
门诊医生 连续阅读报告并确认已阅 → 开具本院／外延处方或无需用药 → 可选病历修订 → Encounter 完诊
收费员   药品费用支付与合成医保待遇结算
药师     部分或完整发药，扣减库存；全部责任收敛后 Scenario Run 结束
```

**住院**：出院、财务结算、清床和病案归档是四个不同动作，DRG 分组在归档时冻结。

```text
门诊医生 开住院证（或登记员从就绪合成病例直接入院）
登记员   登记入院，收取可选预交金
病区护士 接诊分床
住院医生 确认诊断(POA)，开长期／临时／PRN 医嘱 → 病区护士校对 → 药师发药、护士给药执行
         检验检查开立 → 病区护士按采血管合管送检 → 连续阅片已阅；需要时三方转科
         手术：六要素通知单与结构化知情同意 → 耗材预留 → 造影／同台转 PCI 与台内基数药 → 完术核实
住院医生 开出院医嘱 → 病区护士办理出区
收费员   患者医保待遇与出院首次冻结结算 → 病区护士清床
住院医生 提交病案首页 → 病案人员审核归档，同时冻结 DRG 分组与医院支付预估
医保办   读取冻结分组，预览并确认模拟核定
```

详细状态机与门禁分别见[门诊业务流程](architecture/outpatient-workflows.md)、[住院与手术流程](architecture/inpatient-workflows.md)、[处方、医嘱与药事](architecture/orders-and-pharmacy.md)、[检验、检查与报告](architecture/examinations-and-reports.md)、[收费、结算与医保](architecture/billing-and-insurance.md)、[临床决策支持与质控](architecture/clinical-decision-support.md)及[临床业务流程](architecture/clinical-workflows.md)；按岗位实际操作一遍，可跟随 [PCI 黄金病例演示](guides/pci-demo.md)。

### 系统内部处理流程

所有入口发起的业务写入都走同一条 Command 路径，正确性由数据库事务和约束保证，而不是由调用方编排。

```text
Web 工作台 / 内置临床助手（高危需人类审批） / clinmesh CLI
  → 解析受信身份与岗位
  → 共享 Command：一个短事务内提交业务事实、审计、Action Trace 和 outbox
  → 事务外的 dispatcher 处理 outbox，调用 LIS／放射／病理／支付模拟器并回写结果
```

事务步骤、幂等与结果未知的恢复见 [SQLite 事务](architecture/storage.md#96-sqlite-事务)与 [Outbox](architecture/storage.md#97-outbox)，临床助手审批语义见[审批门禁与原位协作](architecture/agent-integration.md#75-人工审阅语义)。

### 开发协作流程

ClinMesh 默认由主 Agent 与开发者协作推进开发：先把需求说清，再连续实施，最后通过 PR 合入 `main`。

```text
澄清需求   目标、范围、验收条件、设计取舍和验证方式；现成事实由 Agent 查证
  ↓
记录需求   非平凡需求以 GitHub Issue 正文维护唯一正式规格（单票 spec 或 1 父 + N 自包含子票）
           通过原生 sub-issues 与 blocked_by 追踪独立纵向切片
  ↓
实施       独立工作分支；可并行的切片使用仓库外 worktree，由主 Agent 集成
           行为变化测试先行；复杂状态变化只进共享 Command 模块
  ↓
同步文档   同一 diff 更新受影响的合同文档与本体绑定；非平凡架构、流程、协议或测试策略新增 Agent Note
  ↓
验证       先跑覆盖变更的最小检查；跨包接口、构建或发布路径变化再跑 pnpm check
           UI 变化用 Playwright 从真实入口验证
  ↓
审查       code-review：Standards 与 Spec 双轴并行审查同一份完整快照，修复 findings
  ↓
交付       简体中文 Conventional Commit → push 工作分支 → PR（仓库模板，附真实验证证据）
  ↓
合并收尾   合入 main 后同步本地 main，清理已合并的本地分支；可复用的坑写入工程记忆
```

每一步的授权边界以对应规则为准：外部写入边界见[实施与交付](engineering/agent-development.md#实施与交付)，提交与 PR 格式见[消息与提交规范](engineering/agent-development.md#消息与提交规范)，规格与拆票见[Issue 规则](engineering/agents/issue-tracker.md)，检查选择见[测试策略](TESTING.md)。

## 代码地图

仓库是 pnpm workspace + Turborepo 的 TypeScript monorepo。

| 路径 | 职责 |
| --- | --- |
| `apps/server` | Hono 模块化单体后端：薄 `src/kernel/`、L1–L4 共 17 个规范模块（`src/modules/*`）、`ModuleHost` 装配、100% SQLite 表所有权清单、SQLite 迁移、`config/drg/` 审核配置与 Web 静态资源入口 |
| `apps/web` | Vite + React 19 多空间医院工作台：共享 `src/shell/` + 11 个按域对齐的 `src/features/*`（含临床助手、语音、设置中心 `modulesAndPacks`/`artifactRemotes` 与数据治理） |
| `apps/cli` | `clinmesh` CLI（HIS / FHIR / `data` 目录与离仓分发）、human profile、Agent task runtime 与 `skills/` 下的九个 `clinmesh-*` 运行时 Skills |
| `apps/docs` | Rspress 交互式文档门户、公开投影白名单（`public-manifest.ts`）与 `scripts/` 投影／产物校验脚本 |
| `packages/contracts` | Zod schema、DTO、HIS Operation Catalog、数据治理契约、Agent 能力清单、语音与 FHIR 辅助类型 |
| `packages/core` | 无平台依赖的领域纯函数、临床评分、组套预筛与客户端规则 |
| `packages/ui` | 基于 `@ui-sdk/react` 与 Tailwind CSS 4 的交互原语、外观主题引擎与语义 token |
| `packages/ontology` | 自包含业务本体解析、跨模型引用校验与图谱查询内核 |
| `packages/data-foundation` | 独立数据底座：`clinmesh.asset.v1`/`contract.v1`/`pack.v1`、Data Catalog SQLite、`BlobStorePort`、Local/S3/R2/HF/HTTPS 离仓分发、Pack 生命周期、SQL on FHIR v2、可选 DuckLake 湖仓与外部 Recipe Runner 协议 |
| `packages/agent-mirage` | 可选 Mirage 只读 VFS 探索（6 挂载点 + `Case Truth` 硬隐藏）与虚拟 `clinmesh` CLI（写入经 `OperationClient` 路由回 `CommandExecutor`） |
| `data/` | 仓内单一受控数据治理目录：`manifests/`、`hospital-packs/`（ClinMesh 临床仿真医院配置包）、`imaging/`、`pathology/`、`recipes/`、`view-definitions/`（不含原始患者数据或像素） |
| `docs/` | 顶层固定 8 份全大写核心文档，以及 `guides/`、`architecture/`、`engineering/`、`ontology/`、`glossaries/`、`decisions/`、`memory/`、`research/`、`postmortem/`、`benchmarks/` |
| `scripts/` | 归类为 `ci/`、`dev/`、`verify/` 的 CI 编排、受管重启开发运行器与 AST 边界／UI／文档／本体校验脚本 |

前端状态分工固定：TanStack Query 拥有服务端状态，Zustand 只保存客户端视图状态，详细包边界见[前端架构](architecture/frontend-architecture.md)。

## 第一天上手

1. 按[部署指南](guides/deployment.md)安装依赖、复制 `.env` 并运行 `pnpm dev:server`，用合成账号登录。
2. 以管理员在“模拟数据”一键准备固定 PCI 病例或心肾专病 `Authored Case Pack`，再依次切换挂号员、分诊护士、门诊医生、收费员和药师，走完一次门诊闭环。
3. 浏览[词汇表索引](../GLOSSARY-MAP.md)与[医院业务全景](BUSINESS.md)，熟悉医院业务、数据资产治理、仿真评测与系统智能体四上下文统一术语。
4. 运行 `pnpm clinmesh operations list`，离线查看 Agent 可用的全部 operation。

## 按方向继续阅读

| 你要做的事 | 先读 |
| --- | --- |
| 按模块／切片查入口与十岗位及患者操作 | [Preview 功能地图](guides/feature-map.md)、[十个职工岗位与患者操作手册](guides/role-playbooks.md)、[部署与运行指南](guides/deployment.md) |
| 任何业务或接口修改 | [系统架构导航](ARCHITECTURE.md)、[医院业务全景](BUSINESS.md)、[词汇表索引](../GLOSSARY-MAP.md) |
| 后端业务流程 | [临床业务流程](architecture/clinical-workflows.md)、[门诊业务流程](architecture/outpatient-workflows.md)、[住院与手术流程](architecture/inpatient-workflows.md)、[处方、医嘱与药事](architecture/orders-and-pharmacy.md)、[检验、检查与报告](architecture/examinations-and-reports.md)、[收费、结算与医保](architecture/billing-and-insurance.md)、[临床决策支持与质控](architecture/clinical-decision-support.md)、[FHIR 与 Command 合同](architecture/fhir-and-commands.md)、[存储与事务](architecture/storage.md) |
| 前端界面与主题 | [前端架构](architecture/frontend-architecture.md)、[临床 UI 设计合同](DESIGN.md) |
| 临床助手与 CLI | [Agent 接入与能力边界](architecture/agent-integration.md)、[临床助手能力与协作指南](guides/agent-capabilities.md) |
| 数据、病例、素材与 DRG | [数据架构与素材边界](DATA.md)、[仿真、病例与素材](architecture/simulation.md)、[DRG 条件分组](architecture/drg-grouping.md)、[DRG 离线资料储存合同](architecture/drg-reference-storage.md) |
| 参与开发与交付 | [Agent 工程开发](engineering/agent-development.md)、[测试策略](TESTING.md)、[文档规则](AGENTS.md) |
| 需求、路线图与决策背景 | [演进路线图](ROADMAP.md)、[Issue 规则](engineering/agents/issue-tracker.md)、[Agent Notes](decisions/README.md) |
