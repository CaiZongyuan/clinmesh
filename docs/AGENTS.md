# AGENTS.md — Documentation

本文是 ClinMesh 文档体系的治理宪章、目录铁律与维护操作手册，规定 `docs/`、根级词汇表索引、业务本体与公开文档门户的内容归属、维护流程与检查门禁；Agent Note 格式与生命周期见 [`docs/decisions/README.md`](decisions/README.md)。

## 目录铁律

- **仓库根目录清爽化**：根目录只保留工作区清单、构建配置与极少数根入口文件（`README.md`、`AGENTS.md`、`GLOSSARY-MAP.md`，根级 `*.md` 白名单由 `scripts/verify/verify-docs.ts` 自动门禁守卫）以及单一受控数据治理目录 `data/`（`data/{manifests,hospital-packs,imaging,pathology,recipes,view-definitions}/`）；严禁向根目录新增杂项目录。运行期 DRG 审核配置归 `apps/server/config/drg/`，产品运行时 CLI Skills 归 `apps/cli/skills/`，业务本体归 `docs/ontology/`，PR 模板归 `.github/PULL_REQUEST_TEMPLATE.md`，工程脚本归 `scripts/{ci,dev,verify}/`，门户投影与产物扫描脚本归 `apps/docs/scripts/`。
- **`docs/` 顶层固定 8 份全大写核心文档**：`docs/` 顶层仅允许存在下表列出的 8 份全大写 `.md` 文件，严禁新增第 9 份散落 `.md`，`scripts/verify/verify-docs.ts` 自动门禁会直接阻断任何违规文件。原 `docs/index.md` 已退役，门户首页由 Rspress 落地页 `/` 与 [`docs/PRODUCT.md`](PRODUCT.md) 共同承担。
- **单一事实源与唯一 owner**：当前行为由代码实现、业务本体（`docs/ontology/`）与唯一合同文档共同说明；正式活动需求归 GitHub Issue，长期取舍理由归 Agent Note，外部标准核验归研究记录，排障线索归工程记忆。修改事实时只改详细 owner，其余导航与索引仅写摘要并用相对链接指向 owner。

## `docs/` 顶层 8 份核心文档归属

| 文件 | 唯一所有权边界 | 何时更新 |
| --- | --- | --- |
| [`docs/AGENTS.md`](AGENTS.md) | 文档目录铁律、内容归属表、维护操作手册与写作／校验规约 | 新增二级目录、调整文档治理规则或校验门禁时 |
| [`docs/PRODUCT.md`](PRODUCT.md) | 产品定位、当前能力边界、核心流程摘要、代码地图与新成员总览（不拥有细粒度合同） | 重大产品形态、入口变化或顶层能力边界增删时 |
| [`docs/BUSINESS.md`](BUSINESS.md) | 中国公立医院业务域全景、四上下文词汇表导航、业务本体切片入口与临床 owner 路由 | 新增临床子域、业务本体切片或调整医院业务域全景时 |
| [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) | 系统架构任务路由表（“改什么技术域 → 读哪份 `docs/architecture/` 合同”） | 新增、拆分或重命名 `docs/architecture/` 详细合同时 |
| [`docs/DESIGN.md`](DESIGN.md) | 临床 UI 设计语言、多空间框架、密度排版、语义 Token、外观引擎与组件交互规范（不含业务状态机） | 调整 UI 原则、Token、主题引擎、共用布局或 `@ui-sdk/react` 前端交互合同时 |
| [`docs/DATA.md`](DATA.md) | 两区数据合规红线、仓内受控 `data/` 目录、数据层与资产全景、参考／指南库、公开去标识素材与隐私隔离总路由 | 新增数据类别、离线参考库、素材边界或隔离红线时 |
| [`docs/TESTING.md`](TESTING.md) | 测试层级、测试设计准则、可观察证据、检查命令、CI 分流矩阵与领域验证合同 | 调整测试分层、CI 分流策略、性能／影像／病例／安全验证门禁时 |
| [`docs/ROADMAP.md`](ROADMAP.md) | 仓内**唯一**允许登记 `planned` 方向的演进路线图索引（与当前实现硬隔离；具体规格归 GitHub Issue） | 新增规划方向，或某项能力落地后将其移出路线图并转交当前合同 owner 时 |

## 二级目录与仓内关联归属

| 路径 | 职责边界 | 公开门户策略 |
| --- | --- | --- |
| `docs/guides/` | 面向用户的操作与运行手册：`deployment.md`、`pci-demo.md`、`imaging.md`、`pathology.md`、`agent-capabilities.md`、`disease-pack-authoring.md`、`integration-assessment.md` | 列入 `Public Manifest` 公开投影 |
| `docs/architecture/` | 细粒度技术与业务合同：系统拓扑、FHIR/Command、Agent 接入、临床六大子域、DRG 分组、`drg-reference-storage.md`、`frontend-architecture.md`、存储事务、仿真病例、安全可靠性 | 列入 `Public Manifest` 公开投影 |
| `docs/engineering/` | 工程协作规范与模板：[Agent 工程开发](engineering/agent-development.md)、[`agents/`](engineering/agents/issue-tracker.md)（Issue、领域索引与标签适配）与[`templates/`](engineering/templates/README.md)（Agent Note 模板等；PR 模板归 `.github/PULL_REQUEST_TEMPLATE.md`，Issue 模板归 `.github/ISSUE_TEMPLATE/feature-spec.md`） | 仅白名单页面（如 `agent-development.md`）公开 |
| `docs/ontology/` | 与实现解耦的 `Ontology Suite`（11 类正交业务模型 YAML）与独立 `Implementation Binding`（首期 `outpatient/`），由 `packages/ontology/` 解析校验 | 按 `Public Manifest` 投影至交互式本体浏览器 |
| `docs/glossaries/` | 四上下文领域词汇表（`clinical-his/GLOSSARY.md`、`data-governance/GLOSSARY.md`、`simulation/GLOSSARY.md`、`system-agent/GLOSSARY.md`），由根 [`GLOSSARY-MAP.md`](../GLOSSARY-MAP.md) 统一索引 | 全量列入 `Public Manifest` 公开投影 |
| `docs/decisions/` | 长期有效的架构、流程与测试取舍；生命周期与写法见 [Agent Notes](decisions/README.md) | 全部 `implemented` 条目经受控提取投影至 ADR 时间线（精选条目同步全文页）；`proposed` / `rejected` 严禁公开 |
| `docs/memory/` | [工程记忆](memory/memory.md)拥有稳定协作偏好并按场景索引紧凑排障线索，不作为产品合同权威 | **内部资料，严禁公开** |
| `docs/research/`、`docs/postmortem/` | [研究索引](research/README.md)保存独有外部标准与数据核验（结论已吸收或未采用的外部拆解直接删除，由 Git 历史保留）；`postmortem/` 记录故障复盘 | **内部资料，严禁公开** |
| `docs/benchmarks/` | Agent 评测基线快照与汇总报告 | 仅 `SANITIZED_PUBLIC_DATA_SOURCES` 登记的脱敏轨迹经强制剥离长回复、手改表单原文与隐藏病例真值后投影至 `/agent/traces`，由 `verify-docs-dist` 守门 |
| `apps/docs/`、`apps/docs/public-manifest.ts` | Rspress 交互式文档门户配置、12 类 Projection View、公开投影白名单（`Public Manifest`）与单遍提取／扫描脚本；维护细则见 [`apps/docs/AGENTS.md`](../apps/docs/AGENTS.md) | 门户构建工程本身 |
| `data/` | 仓内受控数据治理目录：`data/manifests/`（参考目录、指南、DRG 锁文件与映射）、`data/hospital-packs/`（声明式医院配置包）、`data/imaging/` 与 `data/pathology/`（公开去标识素材清单，不含像素）、`data/recipes/`（外部摄取配方）与 `data/view-definitions/`（SQL on FHIR v2 视图定义） | **严禁公开投影**（`FORBIDDEN_PUBLIC_PREFIXES` 含 `data/`；由 `verify-docs` 一并守卫 Markdown 链接） |
| `apps/cli/skills/`、`apps/server/config/drg/` | 产品运行时 `clinmesh-*` CLI Skills 与本机 DRG 审核配置／署名文档 | 随代码运行，由 `verify-docs` 一并守卫链接 |

## 文档维护操作手册（改什么 → 改哪份 → 跑什么）

| 你改动了什么 | 必须同步哪份 owner 文档 | 运行什么检查 |
| --- | --- | --- |
| 医院临床业务流程、状态机、门禁或医技／药事／收费／DRG 规则 | `docs/architecture/` 对应子域合同；若属门诊本体覆盖范围同步 `docs/ontology/outpatient/` 与 `docs/glossaries/clinical-his/GLOSSARY.md`；若改变业务全景则补摘要到 `docs/BUSINESS.md` | `pnpm doc-sync`（涉本体加 `pnpm verify:ontology`） |
| FHIR R5 能力、SearchParameter、Command 协议或错误语义 | `docs/architecture/fhir-and-commands.md`；跨包或安全边界变化同步 `docs/architecture/security-and-reliability.md` | `pnpm verify:docs` |
| 内置 `Clinician Assistant` 能力策略、UI 桥接或 `clinmesh` CLI `cliPath`/schema | `docs/architecture/agent-integration.md`、`docs/guides/agent-capabilities.md` 与对应 `apps/cli/skills/clinmesh-*` Skill（同 diff 同步 Operation Catalog 与漂移测试） | `pnpm verify:docs` + 对应 CLI/Skill 测试 |
| 前端包拓扑、多空间壳层、语义 Token、外观引擎或共用卡片交互 | 包边界与状态归 `docs/architecture/frontend-architecture.md`，视觉与组件交互归 `docs/DESIGN.md` | `pnpm verify:docs` + `pnpm lint:ui-consistency` |
| 本地安装运行、参考库／指南同步、AI 模型／语音配置、DRG 审核配置或影像／病理素材操作 | `docs/guides/deployment.md`、对应专题手册（`docs/guides/{pci-demo,imaging,pathology}.md`）及 `apps/server/config/drg/README.md`；数据与隐私红线变化同步 `docs/DATA.md` | `pnpm verify:docs` |
| 专病包格式、考卷、启用门禁或制作流程 | 格式与门禁归 `docs/architecture/clinical-decision-support.md`，制作步骤归 `docs/guides/disease-pack-authoring.md` | `pnpm verify:docs` |
| 测试层级、CI 分流、浏览器／性能／影像／病例合同 | `docs/TESTING.md`（若调整 CI 脚本同步 `scripts/ci/` 与测试） | `pnpm verify:docs` |
| 非平凡架构、流程、协议或测试策略取舍 | 按 [`docs/decisions/README.md`](decisions/README.md) 在 `docs/decisions/` 新增或更新 Agent Note | `pnpm verify:docs && pnpm verify:agent-notes` |
| 长期方向规划，或既有 `planned` 项正式落地 | `docs/ROADMAP.md`（落地后从路线图移除，把已实现行为写入对应当前合同 owner） | `pnpm verify:docs` |
| 稳定协作偏好或可复用排障经验 | 高频防错入对应范围 `AGENTS.md`；稳定偏好入 `docs/memory/memory.md`；低频排障入 `docs/memory/` 场景子页 | `pnpm verify:docs` |
| 新增／移动／删除公开文档或本体切片 | 按下方 5 步流程同步 `apps/docs/public-manifest.ts` 与全仓相对链接 | `pnpm docs:check` |

## 新增 / 移动 / 删除文档的 5 步标准维护流程

1. **确认唯一 owner 与落点**：先核对上表确认该事实应归属哪个既有 owner，避免新建重复文档；确需新增专题文档时，只允许放入对应二级目录（`guides/`、`architecture/`、`engineering/`、`decisions/`、`memory/`、`research/`、`postmortem/`），禁止写入 `docs/` 顶层或仓库根目录。
2. **仅改 owner，并在索引做摘要链接**：把详细规范写入唯一 owner；在 `docs/PRODUCT.md`、`docs/BUSINESS.md`、`docs/ARCHITECTURE.md`、`docs/DATA.md` 或 `README.md` 等总路由中只补充一句摘要与相对路径链接，不复制正文。移动或删除章节前，先全仓搜索入站相对链接、标题 `#anchor` 以及代码报错文案中的文档锚点引用（例如 `docs/guides/deployment.md#旧格式-drg-登记的局部恢复`）。
3. **同步公开白名单（`Public Manifest`）**：若涉及公开文档新增、移动、重命名或删除，同步更新 [`apps/docs/public-manifest.ts`](../apps/docs/public-manifest.ts) 中的 `source` / `route` 配置；严禁把 `docs/memory/`、`docs/research/`、`docs/postmortem/`、`docs/decisions/proposed/`、`docs/decisions/rejected/` 或 `data/` 受控目录列入公开白名单（发布细则见[文档发布](engineering/agent-development.md#文档发布)）。
4. **同步业务本体与四上下文词表**：若改动引入、重命名或变更了医院临床业务实体、状态机、动作语义或跨上下文术语，同步更新 `docs/ontology/` 对应模型／`bindings.yaml` 与 [`GLOSSARY-MAP.md`](../GLOSSARY-MAP.md) 下的对应 `docs/glossaries/*/GLOSSARY.md`。
5. **运行门禁校验**：纯文档／决策／本体变更运行 `pnpm verify:docs && pnpm verify:agent-notes && pnpm verify:ontology`（即 `pnpm doc-sync`）；涉及公开白名单、门户投影或路由变更时运行 `pnpm docs:check` 校验构建与产物零泄露。

## 生命周期与写作规则

- **禁止缓存代码环境（Environment Cache）**：具体测试文件名列表、完整路由清单、Tool 明细大表、合成价目分值与锁文件哈希由代码、schema 与 lockfile 权威拥有，文档只保留架构不变量、状态边界与失败语义。
- **单一当前状态（唯一例外：`docs/ROADMAP.md`）**：除 [演进路线图](ROADMAP.md) 明确标注 `planned` 的方向条目外，其余文档只描述已实现的当前状态，删除未落地的早期设想、评审轮次、实现流水与已完成的一次性迁移故事；历史修订由 Git 保存，不建 `completed/` 或 `archived/` 副本。
- **按分支渐进披露**：单文件混入多个独立修改域且过长时按任务边界拆分至对应二级目录，保持每个文档聚焦单一变更域。
- **格式与链接**：一个自然段使用一条物理行，代码块、表格和列表按 Markdown 结构换行，UTF-8 无 BOM 且以单个 LF 换行结尾。仓库内链接使用大小写精确匹配的实际相对路径；公开页面中的本机 `localhost` 地址写成反引号代码 span，提及本地只读 `references/` 或已退役文件时不建 Markdown 链接，不手工编辑 `apps/docs/.generated/` 等构建生成目录。

## Verification

- Markdown 链接、锚点、目录铁律与格式：`pnpm verify:docs`（`scripts/verify/verify-docs.ts`）
- Agent Note 结构与相对路径：`pnpm verify:agent-notes`（`scripts/verify/verify-agent-note-format.ts`）
- 业务本体 YAML 与跨模型绑定校验：`pnpm verify:ontology`（`scripts/verify/verify-ontology.ts`）
- 公开交互式文档门户投影、构建与泄露扫描：`pnpm docs:check`（调用 `apps/docs/scripts/project-doc-site.ts` 与 `apps/docs/scripts/verify-docs-dist.ts`）
- 常规文档同步与本体校验可直接运行 `pnpm doc-sync`；涉及公开白名单或门户结构时运行 `pnpm docs:check`。
