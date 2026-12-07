# Agent Note: 统一检索引擎（@clinmesh/retrieval）、医生友好型科研前沿与持久化自动化调度架构

Status: proposed

## Problem

ClinMesh 已在双层模块化单体、统一数据底座（`@clinmesh/data-foundation`）、科研情报与课题验证闭环（M0–M6、M8）上形成基础能力，但在面向临床医生和智能体的日常信息获取、循证检索与定时自动化方面仍存在五项结构性短板：

1. **学术连接器耦合在科研模块且仅支持单次搜索**：现有 `apps/server/src/modules/research/infra/connectors/` 仅定义单次 `search()`，缺少统一的 `fetch()` / `sync(cursor)` / 撤稿与勘误核验协议，也没有 Crossref（ISSN 期刊订阅）、RSS/Atom/JSON Feed、Unpaywall、MeSH 词表扩展与免费临床 API 源（`openFDA` / `DailyMed` / `MedlinePlus`）；本地 `wiki-search.ts` 仍停留在纯 JS 内存 BM25，未利用已有 `better-sqlite3` 的 FTS5 倒排索引。
2. **订阅模型混写、缺少源级水位隔离与重复配置界面**：现有 `research_topic` 将研究专题、查询式、数据源与刷新策略混于一表，单源失败会误推进 `last_synced_at` 水位，且阅读状态未按个人 `Actor` 隔离；前端在设置页与科研页存在两套重复硬编码的连接器配置表单，且存在人为的检索读取隔离墙，未能按场景灵活开关搜索源。
3. **缺少版权与辖区治理维度**：现有 `Data Usage Policy` 聚焦患者隐私与 DUA 合规，尚未单独表达文献/指南/说明书的来源版权、辖区（如 `US-FDA` 与中国 `NMPA`）与商业 AI 使用许可（如 WHO `CC-BY-NC-SA`、NICE 非 AI 许可），在研发参考与商用严格建库两类部署场景下缺少统一准入裁决。
4. **缺少跨全局的持久化定时调度与统一通知收件箱**：现有 `OutboxDispatcher` 仅负责事务后事件投递，缺乏支持重启恢复的统一 `Schedule`（一次/周期/触发复权）、任务依赖/租约/人工阻塞审批与 `Actor Inbox`；不仅科研订阅和日报缺少可靠调度，后续临床助手的定时提醒、多智能体协作任务与远期 `feat/im` 群聊 Agent Team 及患者随访也缺少共享引擎。
5. **科研界面工程术语过重，不贴合临床医生 3 秒抓重点的阅读习惯**：原有列表偏重技术状态与检索结果堆叠，缺乏类似 Nature 医学期刊头版与 Hugging Face Daily Papers 的清晰编辑层级（「今日焦点研究 → 一句话临床结论 → 3 个定量指标 → 结构化 PICO 精读 → 一键收藏/转证据/复制引文/发起课题」）。

## Proposal

在坚持单进程 TypeScript 模块化单体、零重型常驻中间件、零强制 Python 依赖与临床医生前台极简交互的原则下，分五个里程碑落地统一检索引擎、医生版科研前沿与持久化调度底座：

### 1. 独立共享检索包 `@clinmesh/retrieval` 与薄宿主 `modules/retrieval`（M1）

- **新增独立共享包 `packages/retrieval`（`@clinmesh/retrieval`）**：零 Hono、零 React、零 `pi-durable` 依赖，可同时服务 `apps/server`、`apps/cli`、检索 Benchmark 与远期桌面端。核心抽象收敛为 `RetrievalProvider`（`search?` / `fetch?` / `sync?` / `discover?`）与 `RetrievalEngine` 四原语（`search(fast|balanced|deep)`、`fetch`、`retain`、`get` + `sync`）。
- **明确领域术语与三层物理隔离**：
  - 将检索管理的条目定名为 **`Retrieval Item`**（具 `reference-only` / `cached` / `retained` 三态，严格区分于发布态不可变的 `Data Asset` 与 FHIR Resource）；
  - 检索索引与 L2 API 响应缓存独占**独立可删可重建的 `.data/clinmesh-retrieval.sqlite`**（`SearchIndexPort` 抽象 + V1 默认 `better-sqlite3` FTS5 中英文分词/n-gram + 内存 L1 LRU 与 Singleflight），绝不向 HIS 主库写入 FTS5 影子表或缓存噪声；
  - 大体积留存原件（JATS XML / SPL XML / PDF）复用既有 `BlobStorePort`（`.data/blobs/`）；订阅、源级水位与个人阅读态归 Operational SQLite 单模块独占（登记 `table-ownership.ts`）。
- **正交版权治理 `ContentRights`**：在 `@clinmesh/contracts` 定义 `ContentRights`（许可、辖区、元数据索引/全文留存/商业使用/AI 推理/训练/再分发权）并接入现有 `Policy Gateway`，沿用 `advisory`（默认，本地研发/非商仿真明示风险与出处，不破坏现有 58 份离线指南可用性）与 `strict`（商用部署强拦截 `unknown` 与非商全文留存/AI 索引）双模治理。

### 2. 全量一期原生 Provider 与统一搜索源管理台（M2）

- **升级与新增原生 TS Provider**：将现有 6 个学术连接器迁入/适配统一契约并补齐 `fetch`/`sync`；新增 **`Crossref`**（ISSN 期刊发现、增量游标与撤稿/勘误核验）、**`RSS / Atom / JSON Feed`**（基于轻量 TS 解析库，支持 `ETag`/`Last-Modified`）、**`Unpaywall`**（开放全文路由）、**`MeSH`**（医学主题词扩展）及**本地统一 FTS5 Provider**（离线 58 份指南 + 已留存文献 + LLM Wiki）；首批原生接入免费开放临床源 **`openFDA`**（CC0）、**`DailyMed`**（SPL 说明书）与 **`MedlinePlus`**（开放健康主题 XML），强制标注 `jurisdiction` 与 `ContentRights`。
- **取消人为检索读取隔离，落地统一 `/settings/search-sources`**：收拢替代原 `ResearchSourcesSettingsCard` 与 `SourceConfigSheet` 两处重复表单，以医生可直觉理解的分组卡片按场景（`门诊问答` / `科研检索` / `持续订阅`）统一开关所有搜索源并配置通用 Webhook；将 `Advisory`/`Strict` 版权策略收进底部可折叠的管理员高级选项。守住两条不可逆底线：① 外发搜索查询永久剥离 `Case Truth` 与未脱敏患者身份；② 检索命中仅作带来源/辖区标注的只读参考，写回临床确定性规则仍须人工显式确认。

### 3. 通用持久化 `automation` 调度与收件箱引擎（M3）

- **在服务端新增通用核心模块 `apps/server/src/modules/automation/`**：吸收 `@vercel/board` 的协议原语（`Schedule`、`Coordinated Task`、`Actor Inbox`、`agent via human` 归属），但**不引入其 npm 运行时与易丢任务的内存定时器**，全部基于 `better-sqlite3` 持久化实现并复用既有 `OutboxDispatcher`：
  - **`Schedule` 引擎**：支持一次性（`once`）与周期（`interval`/`cron` + `until`/`maxRuns`）、确定性幂等触发键 `(scheduleId, runIndex)`、触发时复核创建者权限（失效自动 `revoked`）、重启漏跑策略（`catch-up-once` / `skip`）与配额护栏；同时支持确定性系统处理器（订阅同步、简报生成、缓存清理）与受控 `pi-durable` Agent 定时回合（高危或知识写回动作自动挂起为 `blocked: awaiting_approval`）。
  - **`Coordinated Task`**：支持前置依赖（`waiting → ready`）、带租约/世代号的认领（`claimed`）与人工审批阻塞（`blocked`），既服务科研与定时任务，也为后续合入 `feat/im` 后的群聊 Agent Team 任务认领与外部患者随访预留统一内核。
  - **`Actor Inbox` 与幂等通用 Webhook**：按 `Actor` 隔离的统一收件箱（`unread / read / snoozed / archived`），预留与 `feat/im` 通信收件箱对齐的 `InboxPort`，并通过 `OutboxDispatcher` 接出内置飞书 / ntfy / 企微模板的通用 Webhook（走 0600 本机密钥存储与 SSRF 守卫）。

### 4. Research Radar 订阅闭环、医生版 Nature 头版 UI 与 Agent/CLI 四原语（M4）

- **五概念订阅与 RSS/学术容错**：拆分 `Retrieval Provider`、`Retrieval Source`（工作区共享采集、源级游标与成功水位、单源失败绝不推进水位、重叠回看窗口防延迟收录、DOI/PMID/Canonical 跨源去重、预印本转正式出版关联、撤稿/勘误追踪）、个人 `Research Subscription`、个人 `Research Feed Item` 与上层 `Research Topic` 容器（平滑兼容既有专题）。
- **医生版 Variant B（Nature 医学头版风格）前端体验**：在 `/research` 以极简 5 栏目（`今日前沿`、`我的关注`、`我的文献库`、`证据与笔记`、`课题与实验`）承接新旧能力——头版突出「今日焦点研究 + 一句话临床结论 + 3 个核心定量指标」及两栏编辑简讯；精读页提供结构化 PICO 速览、一键收藏（静默触发 `fetch + retain + FTS5`）、一键转 PICO 证据卡、一键发起研究课题、复制标准引文（GB/T 7714 / Vancouver / BibTeX）与按需展开的关联引用；顶部搜索框支持直接粘贴 DOI / PMID / NCT / RSS 链接直达。前端对医生隐藏 `FTS5`、`RRF`、`Cached/Retained`、`watermark`、`leaseEpoch` 等底层术语，系统诊断折叠在管理员区。
- **Agent / CLI 统一原语与二期接口预留**：在 `pi-durable`（临床助手与科研助手共用）与 `apps/cli` 暴露 `retrieval_search`、`retrieval_fetch`、`retrieval_retain`、`retrieval_get` 四原语及 `clinmesh retrieval` / `research` 扩展命令；`@clinmesh/agent-mirage` 保持只读 VFS 投影分工；在包内预留 `external-tool` Provider 接口与四阶 `Skill Receipt` 验证字段（`installation / activation / startup / business`），便于二期零破坏接入 `Sage-Med-Harness` CC0 目录、ToolUniverse/Asta 与 RSI 对比闭环。

### 5. 真实医学语料检索 Benchmark（M5）

- 在 `packages/retrieval/benchmarks/` 建立离线可复现检索评测套件（`pnpm bench:retrieval`，不拖慢日常 `pnpm test`），基于本机 Zone 2 真实 58 份中文/双语指南与公开 PubMed / Europe PMC 摘要语料对比 SQLite FTS5 基线与可选向量/混合引擎（`sqlite-vec` / `Zvec` / `LanceDB`）；仅当候选引擎在医学中英文检索上实现 **Recall@10 或 nDCG@10 提升 ≥ 10%、热查询 P95 ≤ 100 ms 且无跨平台打包/事件循环阻塞风险** 时才考虑引入第二索引引擎。

## Alternatives considered

- **直接引入外部重型检索引擎（Elasticsearch / Qdrant / Milvus）或 RAG 平台（Dify / RAGFlow）**：违背单进程轻量单体与零常驻服务原则，且难以与 ClinMesh 的 `Policy Gateway`、两区数据红线及临床助手原生融合。
- **V1 跳过 Benchmark 直接硬绑 `Zvec` 或 `LanceDB`**：原生 C++/Rust Node 绑定带来跨平台打包与运维复杂度，而 ClinMesh 现有 `better-sqlite3` FTS5 尚未启用；通过 `SearchIndexPort` 隔离并先跑真实医学语料实测可避免过早引入原生依赖。
- **直接引入 `@vercel/board` npm 包作为统一调度与未来院内 IM / 外部患者沟通底层**：经源码核验，其 `local()` 调度器基于内存 `setTimeout`，重启会丢失未到期任务；且其单 Board 通道权限模型缺少 ClinMesh 的 `(Workspace, Epoch)` 隔离、`history_floor_seq` 与外部患者硬隔离，远不如复用并演进已落地的 `feat/im` 通信底座 + 自研 SQLite 持久 `automation` 模块（仅吸收其协议原语）。
- **继续保留检索读取侧硬防火墙与两处重复科研源表单**：会在临床查证说明书或最新 RCT 时制造人为阻力；改为统一 `/settings/search-sources` 按场景配置，同时守住隐私零外泄与临床规则写回人工确认两条真正重要的底线。
- **前台直接暴露三栏运维看板、策略开关与 JSON 工具轨迹给医生**：原型评审证实会带来显著认知负担；改为 Nature 医学头版与结构化临床精读版式，将复杂检索与调度状态收敛至后台静默执行与管理员折叠诊断区。

## Acceptance criteria

- `packages/retrieval` 作为独立共享包零 Hono/React 依赖通过 `pnpm verify:boundaries` 与单元测试；`.data/clinmesh-retrieval.sqlite` 删除后可从业务表与 `BlobStorePort` 完整确定性重建。
- `ContentRights` 接入 `Policy Gateway`：`advisory` 模式下现有 58 份离线指南与非商条目可读并带明确标注，`strict` 模式下 `unknown` 与 `non-commercial` 条目全文留存被确定性阻断。
- 原有 6 个学术连接器与新增 `Crossref` / `RSS` / `Unpaywall` / `MeSH` / 本地统一 FTS5 / `openFDA` / `DailyMed` / `MedlinePlus` 接入统一注册表；`/settings/search-sources` 替代原两处重复配置，支持按场景独立开关。
- `modules/automation` 的 `Schedule`、`Coordinated Task`、`Actor Inbox` 与通用 Webhook 全量持久化于 SQLite（登记 `table-ownership.ts`），经重启恢复、单源 429 失败不误推进水位、幂等重复触发不重复投递、触发复权失效自动 `revoked`、以及 Agent 高危写回挂起人工审批五项自动化测试验证。
- `/research` 交付 Variant B（Nature 医学头版 5 栏目）医生版体验（含精读页一键收藏/转 PICO 证据/发起课题/复制引文/粘贴 DOI 或 RSS 直达），临床助手自然引用启用源且零患者隐私外泄，经 Playwright 桌面与窄屏验证通过。
- `pnpm bench:retrieval` 产出真实语料可复现评测报告，并全量通过 `pnpm check`。

## Risks

- **外部学术与开放临床接口限流或格式变动**：通过每个 Provider 独立限流、L1/L2 缓存、源级水位隔离、离线夹具单测与优雅降级提示隔离风险，不因单一外部源故障影响本地 FTS5 检索与其他源同步。
- **RSS / 预印本 / 跨源重复与延迟收录**：通过 `ETag`/`Last-Modified`、时间重叠回看窗口、DOI/PMID/PMCID/Canonical 规范键去重以及预印本转正关联表防止漏采与重复推送。
- **Agent 定时回合滥用或越权写入**：为每个工作空间与 Actor 设定定时任务并发、频率与每日触发配额上限，触发时强制复核当前岗位权限，所有高风险临床写回与知识库变更一律挂起为 `blocked: awaiting_approval` 待人工确认。
- **模块与表数量增长带来的边界漂移**：所有新包依赖方向与新表所有权同步纳入 `scripts/verify/verify-package-boundaries.ts` 与 `apps/server/src/kernel/table-ownership.ts`，由 `pnpm verify:boundaries` 自动守门。
