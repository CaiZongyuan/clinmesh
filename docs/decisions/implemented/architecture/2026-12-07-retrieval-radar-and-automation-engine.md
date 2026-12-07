# Agent Note: 统一检索引擎（@clinmesh/retrieval）、医生友好型科研前沿与持久化自动化调度架构

Status: implemented

## Problem

ClinMesh 在模块化单体、统一数据底座（`@clinmesh/data-foundation`）与科研课题验证闭环之外，在临床医生与智能体的日常检索、前沿追踪和定时自动化方面存在五项结构性短板：

1. **学术连接器耦合在科研模块且缺少统一协议**：原有连接器仅支持单次 `search()`，缺少 `fetch()`、`sync(cursor)`、撤稿核验、Crossref ISSN 期刊追踪、RSS/Atom/JSON Feed 解析、Unpaywall OA 解析、MeSH 双语主题词扩展以及免费开放临床 API（`openFDA` / `DailyMed` / `MedlinePlus`）；本地检索未启用 `better-sqlite3` FTS5 倒排索引。
2. **订阅模型混写与重复搜索源表单**：原有 `research_topic` 将研究专题、检索词与源级水位混于一表，单源错误可能误推进同步水位且个人阅读态未按 `Actor` 隔离；设置页与科研页存在两套重复硬编码的搜索源表单。
3. **缺少独立的内容版权与法域治理维度**：`Data Usage Policy` 聚焦患者隐私与 DUA 合规，未单独表达文献、指南与药品说明书的版权许可、国家/地区法域（如 `US-FDA` 与中国 `NMPA`）及商业 AI 留存边界。
4. **缺少跨全局的持久化定时调度与统一通知信箱**：原有 `OutboxDispatcher` 仅承担事务后事件投递，缺乏支持重启恢复、幂等触发、权限复核与人工阻塞审批的统一 `Schedule`、`Coordinated Task`、`Actor Inbox` 与外部 Webhook 推送底座。
5. **科研界面工程术语过重**：原有视图面向工程排障堆叠状态卡与多列表，缺少面向临床医生 3 秒抓重点的编辑层级与静默留存阅读体验。

## Decision

1. **独立共享包 `@clinmesh/retrieval` 与 L3 薄宿主 `apps/server/src/modules/retrieval/`**：
   - `packages/retrieval` 零 Hono、零 React、零 `pi-durable` 依赖，对外提供 `SearchIndexPort`、`SqliteFtsSearchIndex`（独立可删可重建 `.data/clinmesh-retrieval.sqlite`，支持中英文双语 2/3-gram + ASCII 分词与 weighted BM25）、`TwoTierResultCache`（L1 LRU + L2 SQLite 缓存 + Singleflight，永不缓存错误响应）、零外部依赖 RSS 2.0 / Atom 1.0 / JSON Feed 1.1 解析器（防 XXE 与 5 MiB 上限）、RRF 跨源融合、DOI/PMID/PMCID/NCT/RSS 智能识别与 GB/T 7714 / Vancouver / BibTeX 引文生成。
   - 收敛 16 类原生 Provider（本地离线 58 份指南、`local-library` FTS5、`pubmed`、`europe-pmc`、`crossref`、`openalex`、`clinicaltrials`、`preprints`、`unpaywall`、`mesh`、`openfda`、`dailymed`、`medlineplus`、`rss`、`zotero-local`、`firecrawl`）并预留二期 `external-tool` 描述符与四阶 `SkillVerificationReceipt`。
   - `ContentRights`（`@clinmesh/contracts/retrieval`）与工作区 `Policy Gateway` 双模联动：`advisory`（默认，保障离线 58 份指南与本地研究可用并显式标注许可提示）与 `strict`（商用部署 fail-closed 拦截 `unknown` 与非商全文留存）；留存原件经内容寻址写入 `BlobStorePort`，API Key 仅存本机 `0600` 密钥文件（`retrieval-secrets.json`）。
2. **L3 通用持久化调度与协作模块 `apps/server/src/modules/automation/`**：
   - 吸收 `@vercel/board` 的协议原语（`Schedule`、`Coordinated Task`、`Actor Inbox`），完全基于 Operational SQLite（迁移 `0140_automation-scheduler-inbox.sql`）持久落地，不引入易丢内存定时器的外部 npm 运行时。
   - `Schedule` 支持 `once` / `interval` / 5 段 UTC `cron`、`untilAt` / `maxRuns`、`missPolicy`（`catch-up-once` / `skip`）、`(scheduleId, runIndex)` 幂等执行键、触发前权限复核（失效自动 `revoked`）以及确定性处理器与受控 `agent-turn`（高风险/知识写入自动挂起为 `blocked: awaiting_approval`）。
   - `Coordinated Task` 支持前置依赖 DAG（审批或完成后自动将下游 `waiting` 解锁为 `ready`）与带世代号租约认领；`Actor Inbox` 按 `Actor` 隔离并支持 `snooze` 到期自动重现；外部 Webhook 支持 `feishu` / `wecom` / `ntfy` / `generic-json` 模板、SSRF 拦截、0600 密钥存储与幂等投递记录。
3. **五概念 Research Radar 闭环与医生版 Nature 医学头版 UI**：
   - 在 `modules/research` 落地 `ResearchRadarService`（迁移 `0139_retrieval-and-radar.sql`），实现工作区共享 `Retrieval Source`（单源 429/错误绝不推进 `last_success_watermark`）到个人 `Research Subscription`、`Research Actor Feed Item` 与 `Research Digest` 的解耦，并在 `automation` 注册 `retrieval.syncDueSources`、`research.generateDigest`、`research.checkRetractions` 三项确定性处理器。
   - 在 `/settings/search-sources` 整合替代原两处重复搜索源表单，支持按 `门诊问答` / `科研检索` 独立开关与外部 Webhook 管理，合规策略与 FTS5 重建折叠于管理员区；顶栏新增静默 `InboxBellPopover` 并链接 `/settings/reminders`（`定时与简报`）。
   - `/research` 升级为医生友好型 **Nature 医学头版 5 栏目**（`今日前沿`、`我的关注`、`我的文献库`、`证据与笔记`、`课题与实验`），配套全高精读抽屉（一句话临床结论、定量指标、一键静默收藏入库、转 PICO 证据卡、发起课题、复制标准引文与按需展开关联文献）。
   - 临床与科研助手经 `pi-durable` 统一接入 4 检索原语（`retrieval_search` / `retrieval_fetch` / `retrieval_retain` / `retrieval_get`）与 `automation_schedule_create`（查询剥离患者 PHI 与 `Case Truth`，输出自然语言法域引注）；`apps/cli` 新增 `clinmesh retrieval` 与 `clinmesh radar` 子命令；`@clinmesh/agent-mirage` 新增可选只读 `/retrieval` VFS 挂载。
4. **可复现离线检索基准与索引升级门槛**：
   - 新增 `packages/retrieval/benchmarks/run-retrieval-benchmark.ts`（`pnpm bench:retrieval`），基于仓内真实指南清单与 500+ 双语临床语料实测 `SqliteFtsSearchIndex`：534 篇文档冷启动 2.97 ms、建索引 13.81 ms（38,679 docs/s）、热查询 P50 = 0.126 ms / P95 = 0.191 ms / P99 = 0.245 ms（7,665 QPS）、Recall@10 = 1.0、nDCG@10 = 1.0、RSS 增量 +4.38 MB。
   - 明确升级门禁：仅当未来向量/混合 `SearchIndexPort` 候选引擎在真实双语临床语料上相对 FTS5 实现 Recall@10 或 nDCG@10 提升 ≥ 10% 且热查询 P95 ≤ 100 ms 时，才考虑引入第二检索索引引擎。

## Alternatives considered

- **直接引入重型外部检索或 RAG 服务（Elasticsearch / Qdrant / Dify）**：破坏单进程 TypeScript 轻量架构，并增加部署运维与权限/两区数据治理割裂成本。
- **跳过实测直接引入原生向量索引（`sqlite-vec` / `Zvec` / `LanceDB`）**：增加跨平台二进制打包复杂度；实测 `better-sqlite3` FTS5 已达亚毫秒热延迟与极高双语召回，通过 `SearchIndexPort` 保持后续无痛插拔更为稳健。
- **直接采用 `@vercel/board` npm 运行时承接院内通信与定时调度**：其 `local()` 调度器基于内存 `setTimeout`，进程重启即丢失定时任务，且缺少医院 `(Workspace, Epoch)` 与外部患者隔离语义；因此仅借鉴其协议原语，在 ClinMesh 内部以 SQLite 持久化落地 `modules/automation`，并与既有 `feat/im` 通信方案保持 `Actor Inbox` 对齐。
- **继续保留检索读取侧硬隔离墙与面向工程师的前台三栏看板**：增加医生查证说明书与前沿文献的心智负担；改为统一按场景管理搜索源、守住隐私剥离与高风险写回人工确认两条硬红线，并以 Nature 头版编辑体验呈现。

## Consequences

- **正向收益**：
  - 检索、订阅追踪与持久化定时调度沉淀为两个零循环依赖的 L3 共享底座（`retrieval`、`automation`），同时服务门诊临床助手、科研雷达、CLI 与未来多智能体协作。
  - 派生索引 `.data/clinmesh-retrieval.sqlite` 与主业务库物理隔离，删库后可随时确定性重建；密钥全部留在 0600 本机文件且纳入 Analytics `protectedPaths` 防越权读取。
  - 临床医生前台去除了底层存储与同步工程术语，在 `/research`、顶栏提醒与 `/settings/search-sources` 获得一致、克制、3 秒可读的临床工作流。
- **维护与边界成本**：
  - 服务端规范模块增至 23 个（新增 L3 `retrieval` 与 `automation`），所有新表均纳入 `table-ownership.ts` 与 `verify:boundaries` 门禁。
  - 二期 `Sage-Med-Harness` CC0 目录、精选 Skill Pack 与三期科研成果生产工作台登记在[演进路线图](../../../ROADMAP.md)，通过已预留的 `external-tool` 与 `SkillVerificationReceipt` 契约平滑演进。
