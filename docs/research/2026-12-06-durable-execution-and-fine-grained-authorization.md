# R3 持久化执行（Saga / 工作流）与细粒度授权一手资料对标研究报告

核验日期：2026-12-06；证据范围：各研究对象的官方 GitHub 源码仓库、官方发行说明、npm 注册表元数据、官方文档站原文及学术出版元数据页（其中仅通过搜索摘要或出版元数据页确认、未逐页通读正文 PDF 的条目已在对应事实后显式标注）。

收录前抽查：DBOS Transact TypeScript 版 `package.json` 运行时依赖仅含 `pg` 而无 SQLite 驱动；`@cedar-policy/cedar-wasm` 为 4.15.0、零依赖并提供 `./nodejs` 子入口（npm 注册表），均与报告一致。

---

## 1. DBOS Transact（TypeScript）

### 版本与许可证
- **版本**：GitHub 仓库 `dbos-inc/dbos-transact-ts` 最新正式版 `v5.7`（发布日期 `2026-11-24`），对应 npm 包 `@dbos-inc/dbos-sdk@5.7.0`（核验日期：2026-12-06）。来源：https://github.com/dbos-inc/dbos-transact-ts/releases/tag/v5.7 、https://registry.npmjs.org/@dbos-inc/dbos-sdk/latest
- **许可证**：核心库采用 **MIT License**；企业控制面/扩展（`@dbos-inc/dbos-enterprise`、DBOS Conductor）为独立商业许可。来源：https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/package.json 、https://docs.dbos.dev/architecture

### 架构要点（事实）
- **无独立编排服务端的库内嵌架构**：DBOS Transact 是直接安装进应用进程的 TypeScript 库，不依赖独立编排服务器（无需类似 Temporal Server 的常驻进程），通过将普通 TypeScript 函数注册为 Workflow 与 Step，在运行过程中把工作流状态、步骤输入输出、队列与定时调度自动检查点（checkpoint）写入关系型系统数据库（System Database）；进程崩溃或重启后从最近已完成步骤恢复。来源：https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/README.md 、https://docs.dbos.dev/architecture
- **TypeScript 版对数据库的硬约束——仅支持 PostgreSQL，不支持 SQLite**：
  - `@dbos-inc/dbos-sdk@5.7.0` 的 `package.json` 运行时依赖仅为 `pg`、`yaml`、`commander`、`superjson`、`serialize-error`，不含任何 SQLite 驱动。来源：https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/package.json
  - `src/system_database.ts` 直接强绑定 `pg`（`Pool`、`PoolClient`、`Notification`），使用 PostgreSQL 专属特性：Advisory Lock（取 `lockName` SHA-256 前 8 字节作为锁键）、`LISTEN/NOTIFY` 通知通道（含数据库触发器与后台合并通知循环）、`statement_timeout`、Postgres SQLSTATE 错误码重试判断与 `runSysMigrationsPg` 迁移器；且在 `docs.dbos.dev/typescript/reference/configuration` 配置文档中无任何 SQLite 选项。来源：https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/src/system_database.ts 、https://docs.dbos.dev/typescript/reference/configuration
  - 对照事实：DBOS 的 **Python SDK** 确实通过 SQLAlchemy 支持 `sqlite:///` 作为系统数据库（官方仍建议生产环境使用 PostgreSQL），但这仅存在于 Python 侧，未在 TypeScript SDK 实现。来源：https://docs.dbos.dev/python/reference/configuration
- **核心表与原语**：系统库在独立 schema（默认 `dbos`）下维护 `workflow_status`、`operation_outputs`、`notifications`、`workflow_events`、`workflow_schedules`、`queues`、`streams` 等表，提供 Workflow 幂等 ID（含 `WorkflowIDReusePolicy`）、步级确定性校验（`DBOSStepNondeterminismError`）与数据库持久队列。来源：https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/src/system_database.ts

### 值得借鉴（判断）
- **“零独立编排服务、库内嵌 + 共享关系库表检查点”的拓扑思想**：与目标架构“单 Node.js 进程 + 单 Operational SQLite、院内单节点部署”高度同构。
- **步级输出检查点与非确定性检测**：DBOS 的 `operation_outputs`（按 `workflow_id + function_id` 记录每步确定性结果与错误）与 `DBOSStepNondeterminismError` 思路可直接借鉴到被研究系统的签批 Saga：每次签批生成冻结的有序步骤计划，每个子步骤执行前查步级检查点、执行后落盘结果，防止恢复重放时步骤漂移或重复调用。
- **内置轻量级持久队列控制**：DBOS 将并发限流、去重与定时调度直接建在同一数据库表上，可作为现有 `outbox_event` 调度器扩展“按端口限流/去重/优先级”时的设计参考（尤其面向 `external-clinical-write` 与 `patient-encounter-feed` 等外部端口）。

### 不应借鉴或不适配（判断）
- **强依赖 PostgreSQL（不可直接采用）**：TypeScript 版 `dbos-transact-ts` 深度耦合 `pg`、`LISTEN/NOTIFY` 和 Postgres Advisory Locks，完全不支持 `better-sqlite3` / SQLite，与目标架构单实例 SQLite WAL 约束直接冲突。
- **多进程水平扩展假设与企业控制面（Conductor）**：其队列分区拉取、多执行器抢占和远端云控制面针对多副本云原生部署设计，在院内离线单节点部署下属于冗余复杂度。

---

## 2. Restate（TypeScript SDK 与服务端）

### 版本与许可证
- **版本**：服务端 `restatedev/restate` 最新正式版 `v1.8.1`（发布日期 `2026-10-21`）；TypeScript SDK `restatedev/sdk-typescript`（`@restatedev/restate-sdk`）最新正式版 `v1.19.0`（发布日期 `2026-12-04`）（核验日期：2026-12-06）。来源：https://github.com/restatedev/restate/releases/tag/v1.8.1 、https://github.com/restatedev/sdk-typescript/releases/tag/v1.19.0 、https://registry.npmjs.org/@restatedev/restate-sdk/latest
- **许可证**：
  - **TypeScript SDK**：**MIT License**。来源：https://registry.npmjs.org/@restatedev/restate-sdk/latest
  - **Restate 服务端**：**Business Source License 1.1（BSL 1.1，源码可用但非 OSI 开源许可证）**，变更日期为发布后 4 年转为 **Apache License 2.0**；附加使用授权（Additional Use Grant）明确允许被许可方生产自用、内部托管平台以及不直接向第三方开放 Restate 原生 API 的上层应用，仅禁止面向外部第三方提供“公开 Restate 托管平台服务”。来源：https://raw.githubusercontent.com/restatedev/restate/main/LICENSE

### 架构要点（事实）
- **独立 Rust 单二进制服务端 + 嵌入式状态存储**：Restate Server 以单个 Rust 二进制（支持单节点或集群模式）运行，不依赖外部数据库（无需 Postgres/MySQL）；其内部采用三层有状态架构：基于 Raft 的元数据存储（metadata store）、落盘持久日志（durable log，作为首要持久层）、以及每个分区处理器用 **RocksDB** 维护的物化状态缓存（默认落盘于 `restate-data` 目录；单节点模式仅需本地持久卷，无需对象存储）。来源：https://docs.restate.dev/server/overview.md
- **服务端驱动的持久日志与三种抽象**：Restate Server 拦截并路由调用至注册的 TypeScript HTTP 端点，将每次步骤（`ctx.run`）、定时器、外部唤醒（Awakeable）与状态变更写入追加日志，崩溃后通过日志重放跳过已完成步骤。编程模型包含无状态 Service、按 Key 严格单写串行且自带 K/V 状态的 **Virtual Object**，以及按 Workflow ID 仅执行一次并支持查询/信号交互的 **Workflow**。来源：https://raw.githubusercontent.com/restatedev/sdk-typescript/main/README.md 、https://docs.restate.dev/guides/databases.md
- **代码优先的 Saga 与幂等/补偿纪律**：官方文档推荐在 `try/catch` 内维护补偿函数数组，仅在遇到业务终态错误（`restate.TerminalError`）时按逆序执行补偿，其余瞬态错误由运行时自动重试；关键规则为**“先生成并持久化幂等键、再注册补偿动作、最后执行带幂等键的外部副作用”**（防止外部调用实际成功但回执丢失时漏补偿）。来源：https://docs.restate.dev/guides/sagas.md
- **与外部关系型数据库的边界**：官方 `Databases and Restate` 指南明确指出，Restate 内部 Virtual Object 状态仅提供单 Key K/V 事务、不支持复杂 SQL 更新；业务核心数据仍需放在独立关系型数据库，Restate handler 访问外部数据库时需自行结合幂等更新、版本号/乐观锁或应用层协调来避免跨库不一致。来源：https://docs.restate.dev/guides/databases.md

### 值得借鉴（判断）
- **“先持久化幂等键与补偿动作，再派发外部写操作”的 Saga 纪律**：直接对应被研究系统 `external-clinical-write`（L3 受控回写端口）的派发前写日志机制，可补强“外部调用发出后网络中断/崩溃”的补偿与对账闭环。
- **`TerminalError` 与可重试瞬态错误的显式分层**：与被研究系统 `docs/architecture/security-and-reliability.md` 已定义的六类失败语义（`validation`/`authorization`/`conflict`/`invariant` 为终态不可重试，`transient` 可退避重试，`ambiguous` 必须先对账）天然对应，应在自研签批 Saga 调度器中显式落地。
- **Virtual Object 的按 Key 单写串行语义**：在单进程签批 Saga 中，可借鉴按聚合键（如 `encounterId` / `patientId`）串行化审批执行队列的思路，减少同一就诊下并发签批或人工接管导致的 CAS 冲突。

### 不应借鉴或不适配（判断）
- **引入第二个有状态常驻进程与独立存储引擎（RocksDB + Raft Log）**：违背目标架构“单 Node.js 进程 + 单 SQLite 文件”的极简院内离线运维形态；系统将多出独立的进程守护、端口注册、版本升级以及 `restate-data` 备份/恢复问题，破坏现有单库在线备份与 `canonical state hash` 完整性校验闭环。
- **破坏“Saga 日志与业务命令 CAS 栅栏同事务原子性”**：因为 Restate 的日志存储在 `restate-data` 而非 Operational SQLite，签批步骤状态推进与 HIS 业务表写入无法落在同一个 SQLite `BEGIN IMMEDIATE` 事务中，反而把本可在单库 ACID 内解决的问题变成了跨存储协调问题。
- **服务端许可证风险**：虽然 BSL 1.1 的附加条款允许医院自部署场景，但其非 OSI 开源属性对开源医院智能体项目的下游再分发与生态采用构成额外限制。

---

## 3. Temporal（TypeScript SDK 与服务端）

### 版本与许可证
- **版本**：服务端 `temporalio/temporal` 最新正式版 `v1.32.2`（发布日期 `2026-11-02`）；TypeScript SDK `temporalio/sdk-typescript`（`@temporalio/workflow` 等同版本族包）最新正式版 `v1.27.0`（发布日期 `2026-11-25`）（核验日期：2026-12-06）。来源：https://github.com/temporalio/temporal/releases/tag/v1.32.2 、https://github.com/temporalio/sdk-typescript/releases/tag/v1.27.0 、https://registry.npmjs.org/@temporalio/workflow/latest
- **许可证**：服务端与 TypeScript SDK 均为 **MIT License**。来源：https://github.com/temporalio/temporal/blob/main/LICENSE 、https://registry.npmjs.org/@temporalio/workflow/latest

### 架构要点（事实）
- **四服务架构与外部关系库依赖**：Temporal Server 由 Frontend、History、Matching、Internal Worker 四个内部逻辑服务构成（小型自托管部署可在单个 `temporal-server` 进程内合跑，另配 Web UI 与一次性 `admin-tools` 迁移工具）；持久化采用事件溯源（Event History 追加表 + Mutable State + Task Queue + Visibility）。来源：https://raw.githubusercontent.com/temporalio/temporal/main/docs/architecture/README.md 、https://docs.temporal.io/self-hosted-guide/small-deployment.md
- **官方明确禁止 SQLite 与嵌入式服务端用于生产**：
  - 尽管 Temporal 源码包含 `common/persistence/sql/sqlplugin/sqlite` 驱动且支持作为 Go 库内嵌（`temporal.NewServer()`），但官方小型自托管指南（`last-updated: 2026-12-02`）与嵌入式服务端指南均发出明确警告：**SQLite（含 `--db-filename` 文件模式）、`temporal server start-dev` 以及嵌入式 Go 服务仅限开发和测试使用；任何需要持久保留工作流的生产部署必须使用 PostgreSQL（12+）、MySQL（8.0.19+）或 Cassandra**（并需预先固定 `numHistoryShards` 且不可事后修改）。来源：https://docs.temporal.io/self-hosted-guide/small-deployment.md 、https://docs.temporal.io/self-hosted-guide/embedded-server.md 、https://raw.githubusercontent.com/temporalio/temporal/main/common/persistence/sql/sqlplugin/sqlite/db.go
- **TypeScript SDK 的确定性隔离与双层模型**：用户代码必须严格拆分为确定性 **Workflow**（禁止直接进行网络、数据库 I/O 或非确定性调用，依赖事件历史重放重建状态）与非确定性 **Activity**（承担数据库读写、外部 API 调用，至少一次或至多一次执行，需幂等）；错误统一经 `ApplicationFailure` 序列化以区分可重试与不可重试；Worker 进程拉取 Task Queue 执行（注：TS SDK 通过独立 V8 isolate / Webpack 打包强制 Workflow 沙箱确定性的实现细节仅据搜索摘要，未读源码原文）。来源：https://raw.githubusercontent.com/temporalio/temporal/main/docs/architecture/README.md 、https://docs.temporal.io/workflow-definition.md 、https://docs.temporal.io/develop/typescript/workflows/timeouts.md

### 值得借鉴（判断）
- **Workflow 编排与副作用（Activity）严格分离 + 工作流版本化意识**：对签批 Saga 而言，应将“状态机推进/步骤编排”与“具体业务 Command 或外部端口调用”清晰解耦，并在 Saga 持久记录中显式固化 `sagaSchemaVersion` 和展开后的步骤清单，避免服务升级修改编排逻辑后导致在途 `pending`/`ambiguous` 签批恢复错位。
- **结构化非重试错误分类（`ApplicationFailure`）与心跳过期/超时分层**：Temporal 将 `ScheduleToStart`、`StartToClose`、`HeartbeatTimeout` 分离的思想，可映射到 `external-clinical-write` 的“派发超时”与“异步回执对账截止时间”两级超时管理。

### 不应借鉴或不适配（判断）
- **重运维拓扑与强制外部数据库**：生产运行要求独立的 Go Server、PostgreSQL/MySQL（两套库 `temporal` + `temporal_visibility`）、Web UI 及预先锁死的 History Shard 数量，与院内单节点、零外部数据库依赖的目标形态严重背离。
- **不可内嵌进 Node.js 单进程**：其嵌入式服务端仅为 Go 库且禁止生产使用；且与 Restate 同理，Workflow 状态存放在外部库中，无法与业务 SQLite `CommandExecutor` 共享同一 `BEGIN IMMEDIATE` 事务来执行 CAS 栅栏。
- **TypeScript 确定性重放约束重**：对于步骤数有限（通常 2–15 步）、结构高度确定（签批变更集）的临床 Saga，引入整套事件溯源重放引擎与沙箱打包机制属于过度工程。

---

## 4. Outbox 与 Saga 模式权威原始资料

### 版本与许可证
- **学术与模式文献（无软件许可证）**（核验日期：2026-12-06）：
  1. **Hector Garcia-Molina & Kenneth Salem (1987)**, *"Sagas"*, *Proceedings of the 1987 ACM SIGMOD International Conference on Management of Data (SIGMOD '87)* / *ACM SIGMOD Record*, Vol. 16, No. 3, pp. 249–259（Princeton CS-TR-070-87）。来源元数据：https://dblp.org/rec/conf/sigmod/Garcia-MolinaS87 （注：ACM DL 返回 403，未直接抓取 1987 年 PDF 正文，核心定义与机制条目仅据搜索摘要与 DBLP 出版元数据）。
  2. **Pat Helland (2007)**, *"Life beyond Distributed Transactions: an Apostate's Opinion"*, *CIDR 2007*。来源链接（HTTP 200）：https://www.cidrdb.org/cidr2007/papers/cidr07p15.pdf （注：本次仅校验官方 PDF 可达性，论点摘要仅据搜索摘要，未逐页解析 PDF 正文）。
  3. **Chris Richardson**, *Pattern: Transactional outbox* 与 *Pattern: Saga*（*microservices.io*，与 *Microservices Patterns* 第 4 章对应，原文已抓取阅读）。来源：https://microservices.io/patterns/data/transactional-outbox.html 、https://microservices.io/patterns/data/saga.html

### 架构要点（事实）
- **Saga 原始模型（Garcia-Molina & Salem, 1987）**：将长生命周期事务（LLT）拆解为一组可独立提交的本地子事务 $T_1, T_2, \dots, T_n$，每个子事务配对一个语义补偿事务 $C_1, \dots, C_{n-1}$；系统保证要么全部 $T_i$ 完成，要么在 $T_j$ 失败时按逆序执行 $C_{j-1}, \dots, C_1$ 逻辑撤销（注：仅据搜索摘要，未读原文）。
- **放弃跨边界分布式 ACID 与拥抱不确定性（Helland, 2007）**：跨独立实体/系统边界不宜依赖 2PC 分布式锁，应通过异步消息、幂等接收、试探/确认/取消（tentative/confirm/cancel）与最终一致性处理跨边界不确定性（注：仅据搜索摘要，未读原文）。
- **Transactional Outbox（microservices.io 原文）**：为避免“更新本地数据库 + 发送外部消息”双写不一致且不使用 2PC，业务写操作在同一本地数据库事务中写入业务表与 Outbox 表；独立 Message Relay 读出并投递，保证“当且仅当本地事务提交时消息才发出”且保序；因为 Relay 在发出消息后、标记已发送前可能崩溃，投递语义必然是 **at-least-once**，因此下游消费者必须幂等（通常通过记录已处理消息 ID 去重）。来源：https://microservices.io/patterns/data/transactional-outbox.html
- **Saga 编排与缺乏隔离性（ACD，microservices.io 原文）**：明确区分 **Choreography（事件协同）** 与 **Orchestration（中央编排）** 两种模式；指出 Saga 相比 ACID 存在两大核心缺陷：① **无自动回滚**（需显式设计语义补偿）；② **缺乏隔离性（缺少 ACID 中的 "I"）**——并发 Saga 之间可能产生脏读、不可重复读与丢失更新等数据异常，必须显式采用隔离对策（Countermeasures，如语义锁、可交换更新、悲观视图、重读校验、版本文件等；原文指向 *Microservices Patterns* Section 4.3）。来源：https://microservices.io/patterns/data/saga.html

### 值得借鉴（判断）
- **Orchestration（编排式）+ 同库 Transactional Outbox 作为签批执行主干**：被研究系统的“签批变更集按序执行既有业务命令”属于强顺序、需人审与审计追踪的业务流，明确应采用 **Orchestration（集中式状态机表）** 而非 Choreography（事件网状协同），并复用 `kernel/` 既有同事务 `outbox_event` 机制驱动 L3 `external-clinical-write` 等外部端口。
- **严格区分三类事务步骤（可补偿 → 枢纽 Pivot → 可重试）**：内部可逆命令（如草稿锁定、本院待审医嘱）放在枢纽前；一旦进入 `external-clinical-write`（已发出外部 HIS/EMR 写请求，尤其是进入 `ambiguous` 或 `committed`），该步即为**枢纽或外部不可自动回滚边界**，绝不能简单触发本地回滚造成院内外状态撕裂。
- **针对缺失隔离性（I）的显式对策**：在“签批组间传递版本号（重读校验/版本文件）”之外，应补齐 **语义锁（Semantic Lock）**——签批启动时在首事务内对变更集涉及的本地草稿/待发医嘱打上 `executing-changeset` 标记，防止医生在签批执行窗口内并发手工编辑或重复提交。

### 不应借鉴或不适配（判断）
- **面向多微服务数据库的 Event-Driven Choreography 与外部 Message Broker / CDC**：microservices.io 的默认背景是“每个微服务独立数据库 + Kafka/RabbitMQ + Debezium Log Tailing”。被研究系统是单进程模块化单体 + 单 Operational SQLite，内部模块间完全可以直接在同事务或同库编排表中完成协同，无需引入外部消息中间件或 CDC 日志解析。

---

## 5. OpenFGA（Zanzibar 模型）

### 版本与许可证
- **版本**：服务端 `openfga/openfga` 最新正式版 `v1.23.0`（发布日期 `2026-11-20`）；Node.js SDK `@openfga/sdk` 最新正式版 `0.9.8`（核验日期：2026-12-06）。来源：https://github.com/openfga/openfga/releases/tag/v1.23.0 、https://registry.npmjs.org/@openfga/sdk/latest
- **许可证**：服务端与 JS SDK 均为 **Apache License 2.0**。来源：https://github.com/openfga/openfga 、https://registry.npmjs.org/@openfga/sdk/latest

### 架构要点（事实）
- **Zanzibar 启发式 ReBAC 模型**：灵感源自 Google Zanzibar 论文（Pang et al., USENIX ATC '19；来源：https://www.usenix.org/conference/atc19/presentation/pang ，PDF 可达 https://www.usenix.org/system/files/atc19-pang.pdf ，仅核验出版页与链接，未通读论文全文），通过类型定义、关系图（直接关系、用户集重写、tupleset 间接推导、`and`/`or`/`but not` 集合运算）表达细粒度权限。来源：https://raw.githubusercontent.com/openfga/openfga/main/README.md
- **条件关系元组（Conditional Relationship Tuples）**：内置基于 CEL 的条件表达式，官方示例直接展示时间窗授权（`current_time < grant_time + grant_duration`，参数类型支持 `TIMESTAMP` 与 `DURATION`），在 Check 与 ListObjects 时传入运行时 `context`（如 `current_time`）动态求值。来源：https://openfga.dev/docs/modeling/conditions.md
- **存储引擎与 SQLite 支持**：支持 `memory`、`postgres`、`mysql` 与 **`sqlite`（官方 README 明确标注为 `SQLite beta`）**，SQLite 驱动使用纯 Go 实现 `modernc.org/sqlite` 并自动设置 WAL 与 `busy_timeout`；首次运行及升级须独立执行 `openfga migrate`。来源：https://raw.githubusercontent.com/openfga/openfga/main/README.md 、https://raw.githubusercontent.com/openfga/openfga/main/pkg/storage/sqlite/sqlite.go 、https://openfga.dev/docs/getting-started/setup-openfga/configure-openfga.md
- **部署与嵌入形态**：提供 HTTP 与 gRPC API，作为独立进程运行（或作为 **Go 库** 嵌入 Go 程序），无 Node.js 进程内嵌库（`@openfga/sdk` 仅为 HTTP 客户端）。来源：https://raw.githubusercontent.com/openfga/openfga/main/README.md 、https://registry.npmjs.org/@openfga/sdk/latest
- **列表查询过滤机制与硬限制**：官方 `Search With Permissions` 文档明确指出 OpenFGA 不存业务元数据，无法直接下推业务 SQL，给出三种模式：① 先搜库再 `/batch-check` 过滤；② 消费 `GET /changes` 端点在业务库中自行构建扁平化的本地权限索引表；③ 先调 `ListObjects`（或流式 `StreamedListObjects`）拿 ID 列表再拼业务查询。并且 `ListObjects` 受 **`listObjectsDeadline`（默认 3s）** 与 **`listObjectsMaxResults`（默认 1000 条）** 截断限制，含 `and` / `but not` 的模型性能开销显著上升。来源：https://openfga.dev/docs/interacting/search-with-permissions.md 、https://openfga.dev/docs/interacting/relationship-queries.md

### 值得借鉴（判断）
- **用统一关系图 + 条件有效期抽象三层照护团队权限**：OpenFGA 的 DSL 证明“个人责任（含 72h 条件只读交班期）、科室/病区池、按任务关联医技辅诊”完全可以统一收敛为“主客体关系元组 + 有效期/权限等级”结构，且将“在诊可写（`attending`）”与“转科后 72h 只读交班（`handoff_viewer` with `expires_at`）”拆为两个清晰关系，比散落在各路由中的 `if/else` 角色判断清晰得多。
- **OpenFGA 方案 2（本地物化扁平关系表）反向印证了单 SQLite 设计的正确性**：在单库架构中，与其先把元组双写到外部 OpenFGA 再拉回 `/changes` 建本地索引，不如直接在 Operational SQLite 中把这三层关系表作为**唯一权威授权索引**与业务写命令同事务更新。

### 不应借鉴或不适配（判断）
- **无法在单 Node.js 进程内嵌**：Go 服务必须以独立常驻进程运行，且其 SQLite 存储为 `beta` 状态并占用独立的 `.db` 文件，违背单进程 + 单业务库约束。
- **双写同步漂移风险**：当医院发生转科（经 `patient-encounter-feed` 同步或本院转科命令）、床位变更或医技任务派发（`service-request-feed`）时，必须同步维护业务库与 OpenFGA 元组库，一旦异步延迟就会出现权限滞后（刚转科仍可写或新接诊看不到患者）。
- **列表查询无法原生 SQL 下推且存在 1000 条默认截断**：对于科室/病区池或全院患者列表，方案 1（先查后滤）违背 `security-and-reliability.md` 第 42 行“禁止先查再 JS 过滤以防 total/排序/分页与时间差泄漏”的铁律；方案 3（`ListObjects` + `IN (...)`）超过千人即被默认上限截断且破坏 SQLite 索引扫描计划。

---

## 6. SpiceDB（AuthZed）

### 版本与许可证
- **版本**：服务端 `authzed/spicedb` 最新正式版 `v1.57.1`（发布日期未从重定向上获取，仅确认 tag 为 `v1.57.1`）；Node.js gRPC 客户端 `@authzed/authzed-node` 最新正式版 `1.6.1`（核验日期：2026-12-06）。来源：https://github.com/authzed/spicedb/releases/tag/v1.57.1 、https://registry.npmjs.org/@authzed/authzed-node/latest
- **许可证**：核心引擎与 Node.js SDK 均为 **Apache License 2.0**。来源：https://raw.githubusercontent.com/authzed/spicedb/main/LICENSE 、https://registry.npmjs.org/@authzed/authzed-node/latest

### 架构要点（事实）
- **完整 Zanzibar 语义实现（含 ZedToken 一致性控制）**：使用 Go 实现，通过 Schema 定义资源、关系与权限；提供 **ZedToken**（对应 Zanzibar Zookie），业务方可在写关系后保存 ZedToken 并在读/查权限时传入 `at_least_as_fresh`，在性能与防陈旧权限读（New Enemy 问题）之间精确权衡。来源：https://raw.githubusercontent.com/authzed/spicedb/main/README.md 、https://authzed.com/docs/spicedb/concepts/datastores
- **Caveats（CEL 条件关系）**：支持将 CEL 表达式绑定到关系上实现 ABAC + ReBAC 融合（如时间窗、属性匹配）；`LookupResources` 遇到 Caveat 时会结合上下文求值或返回条件性结果（`CONDITIONAL`）。来源：https://raw.githubusercontent.com/authzed/spicedb/main/README.md （注：Caveat `LookupResources2` 部分边界行为细节仅据搜索摘要，未读源码原文）。
- **存储引擎——完全不支持 SQLite**：官方 `Datastores` 文档列出的全部引擎为 **CockroachDB、Cloud Spanner、PostgreSQL、MySQL（不推荐）以及纯内存 `memdb`（仅限本地开发测试）**，无 SQLite 后端。来源：https://authzed.com/docs/spicedb/concepts/datastores
- **部署与列表查询过滤**：SpiceDB 以独立 Go gRPC 服务运行，不能内嵌进 Node.js 进程。官方 `Protecting a List Endpoint` 文档承认其分离了权限与业务数据，列出三种列表过滤方式：① 当用户可访问资源数较少（如 `< 10,000`）时，用 `LookupResources` 拿全量 ID 再拼 `WHERE id = ANY(...)`（并明确警告复杂 schema 或大结果集下会迅速变慢，且不提供总数）；② 分页拉取候选集后循环调用 `CheckBulkPermissions` 凑齐一页；③ 使用 AuthZed Materialize 将权限物化为业务库旁的本地反范式视图。来源：https://authzed.com/docs/spicedb/modeling/protecting-a-list-endpoint

### 值得借鉴（判断）
- **因果一致性思维（ZedToken / 同事务同步）**：SpiceDB 强调“权限变更必须对紧随其后的查询立即生效（防止转科/撤权后仍能写入的 New Enemy 漏洞）”。在单 SQLite 架构下，只要将照护关系表的变更与转科、排班、任务派发放在**同一个 SQLite 事务**内，无需 ZedToken 即可天然获得比分布式系统更强的线性因果一致性。
- **AuthZed 官方对“反范式物化视图”的坦诚定位**：连 Zanzibar 标杆实现都指出大列表过滤最终要靠反范式物化表回流数据库，这直接说明在单库单进程场景下直接维护 SQLite 授权投影表是更短、更可靠的路径。

### 不应借鉴或不适配（判断）
- **硬性排除——无 SQLite 支持且必须部署独立 Go gRPC 服务**：与单进程 Node.js + SQLite 离线部署基线完全不兼容。
- **同样存在双写同步与列表过滤割裂问题**：`LookupResources` 不支持精确 `_total` 计数和数据库原生 keyset 分页，`CheckBulkPermissions` 循环分页会破坏 FHIR `/fhir/R5/*` 与 `/api/his/v1/*` 的统一 SQL 下推契约。

---

## 7. Cedar（策略语言与 JS / WASM 嵌入）

### 版本与许可证
- **版本**：官方 Rust/WASM 仓库 `cedar-policy/cedar` 及官方 npm 包 `@cedar-policy/cedar-wasm` 最新正式版 **`4.15.0`**（`cedar-policy`、`cedar-policy-core`、`cedar-wasm` 同版本发布；核验日期：2026-12-06）。来源：https://registry.npmjs.org/@cedar-policy/cedar-wasm/latest 、https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/Cargo.toml
- **许可证**：**Apache License 2.0**。来源：https://raw.githubusercontent.com/cedar-policy/cedar/main/LICENSE 、https://registry.npmjs.org/@cedar-policy/cedar-wasm/latest

### 架构要点（事实）
- **PARC 无状态策略引擎（RBAC + ABAC）**：授权请求由 `Principal`、`Action`、`Resource`、`Context` 四元组加实体集合（`Entities`，支持 DAG 父子层级与属性）组成；语义为默认拒绝（default-deny），支持 `permit` 与 `forbid`（任一 `forbid` 覆盖所有 `permit`），并内置 Schema 静态类型校验与符号验证工具链（`cedar-policy-symcc`）。来源：https://raw.githubusercontent.com/cedar-policy/cedar/main/README.md
- **原生日期与时长数据类型**：`cedar-policy` 默认开启 `default = ["ipaddr", "decimal", "datetime"]` 扩展，内置 `datetime` 与 `duration` 数据类型，可直接表达时间窗比较（如 `72h` 有效期判断）。来源：https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-policy/Cargo.toml 、https://docs.cedarpolicy.com/policies/syntax-datatypes.html
- **真正可在单 Node.js 进程内嵌运行（零额外依赖）**：`@cedar-policy/cedar-wasm@4.15.0` 的 npm 运行时依赖为空（`deps: 无`），提供三个子入口：默认 ESM、Node.js 同步加载子包 `@cedar-policy/cedar-wasm/nodejs`（经 `fs` 同步加载 WASM）与 `@cedar-policy/cedar-wasm/web`，无需外部守护进程或数据库。来源：https://registry.npmjs.org/@cedar-policy/cedar-wasm/latest 、https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/README.md
- **部分求值（Partial Evaluation）的真实边界**：
  - `cedar-wasm/Cargo.toml` 启用了 `features = ["wasm", "partial-eval"]`，并在 `cedar-wasm/src/lib.rs` 与 `cedar-policy/src/ffi/is_authorized.rs` 中确实导出了 `isAuthorizedPartial`（返回包含残余策略的 `PartialAuthorizationAnswer::Residuals`）。来源：https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/Cargo.toml 、https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/src/lib.rs 、https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-policy/src/ffi/is_authorized.rs
  - **关键限制 1（实验性状态）**：`is_authorized_partial` 在源码上明确标注了 `#[doc = include_str!("../../experimental_warning.md")]`，属于**实验性特性**；且新一代基于 Schema 的类型感知部分求值（`tpe`，RFC 95）在 `cedar-policy/Cargo.toml` 中属于独立的实验性 feature，**尚未在 `cedar-wasm/Cargo.toml` 中开启**。来源：https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-policy/experimental_warning.md 、https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-policy/Cargo.toml 、https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/Cargo.toml
  - **关键限制 2（不自带 SQL 翻译器与数据存储）**：Cedar 不保存任何关系数据，调用方必须自行从数据库查出相关实体与属性喂给 WASM；若用部分求值做列表过滤，仍需应用层自行编写并维护“残余策略 AST → SQLite `WHERE` 子句”的编译器（注：残余策略转 SQL 的通用示例见搜索摘要，官方未提供 SQLite SQL 编译器）。

### 值得借鉴（判断）
- **单进程零中间件内嵌 + 策略与业务代码解耦**：在所有对标授权引擎中，Cedar 是**唯一能直接嵌入单个 Node.js 进程运行且无外部服务依赖**的工业级策略引擎。
- **默认拒绝 + `forbid` 优先覆盖语义**：非常适合表达目标架构中的“能力叠加只收紧不放宽”原则——例如：临床助手硬黑名单（`auth.*`/`agent.*`）、转科后 72h 交班期显式 `forbid` 所有写操作只保留读操作、以及专科轻量切片关闭某模块或 L0.5–L2 只读等级时强制 `forbid` `external-clinical-write`。
- **Schema 静态校验与离线策略验证**：如果目标架构未来允许不同医院在 `live` 模式下自定义细粒度策略配置包（类似现有声明式 `Hospital Configuration Pack`），Cedar Schema 可在加载期/CI 期静态拦截引用不存在字段或类型错配的策略规则，避免运行时静默放权或报错。

### 不应借鉴或不适配（判断）
- **不适合作为列表查询过滤（SQL 下推）的主引擎**：`isAuthorizedPartial` 仍标为实验性、`tpe` 未进 WASM，且即便拿到残余策略，将其跨三层动态关系（个人责任+72h 交班、科室/病区池、医技任务关联）安全无损地编译为带索引的 SQLite `EXISTS` 子查询，其开发与维护复杂度反而高于直接维护受控的参数化 SQL 视图。
- **不适合承载高频大图关系遍历**：每次调用 `isAuthorized` 均需将实体集序列化为 JSON 跨 JS–WASM 边界传递，不能把全院患者/任务关系全量塞入 `entities` 数组。

---

## 8. Medplum AccessPolicy（对照基准）

### 版本与许可证
- **版本**：`medplum/medplum` 及 `@medplum/core` 最新正式版 `v5.2.18`（核验日期：2026-12-06；仓内既有对标文档 `architecture-reference-decisions.md` 评估时的固定版本为 `5.1.30`）。来源：https://github.com/medplum/medplum/releases/tag/v5.2.18 、https://registry.npmjs.org/@medplum/core/latest
- **许可证**：**Apache License 2.0**。来源：https://raw.githubusercontent.com/medplum/medplum/main/LICENSE.txt

### 架构要点（事实）
- **声明式资源/交互/字段四级控制**：在 `Project` + `ProjectMembership` 下绑定 `AccessPolicy` 资源，可按 `resourceType` 配置允许的 `interaction`（`read`/`search`/`create`/`update` 等）、只读标记、字段隐藏（`hiddenFields`）、字段只读（`readonlyFields`）及 FHIRPath 写入约束（`writeConstraint`）。来源：https://www.medplum.com/docs/access/access-policies 、https://raw.githubusercontent.com/medplum/medplum/main/packages/server/src/fhir/accesspolicy.ts
- **Criteria 与 `_compartment` 参数化模板**：支持用 FHIR Search 查询串写 `criteria`（如 `Observation?_compartment=%patient`），并在 `ProjectMembership.access.parameter` 中动态替换 `%profile`、`%patient`、`%org` 等变量；官方文档明确标注 `criteria` 限制：**仅支持 `:not` 和 `:missing` 修饰符，不支持链式搜索（chained searches）**。来源：https://www.medplum.com/docs/access/access-policies （注：参数化模板示例语法与 `ProjectMembership.access.parameter` 结构部分参考搜索摘要）。
- **Repository 层直接下推 SQL + Fail-Closed 守卫**：在 `packages/server/src/fhir/repo.ts` 的 `addSecurityFilters()` -> `addAccessPolicyFilters()` 中，Medplum 将匹配当前交互的所有 `policy.criteria` 解析为 `SearchRequest`，直接调用 `buildSearchExpression()` 拼接到主查询的 `SelectQuery` 中（与用户的搜索条件同 SQL 执行）；对于旧式 `policy.compartment` 则使用 PostgreSQL `UUID[]` 列的 `ARRAY_OVERLAPS_AND_IS_NOT_NULL` 条件；若 `criteria` 格式非法，立即抛出 `forbidden`（Fail-Closed，绝不回退为未过滤查询）。来源：https://raw.githubusercontent.com/medplum/medplum/main/packages/server/src/fhir/repo.ts

### 值得借鉴（判断）
- **Repository 统一注入 SQL 过滤表达式（`addSecurityFilters` 模式）**：这是最贴合目标架构“单 SQLite + 查询授权必须下推 SQL + 精确 `_total` 与 keyset 分页”的核心工程范式，应直接延续并扩展到 `fhir_resource`、`fhir_sp_string` 及所有领域队列查询（如门诊/住院患者列表、医技检查队列）。
- **Fail-Closed 守卫原则**：任何无法解析、缺失作用域或超过交班期的策略条件，在查询构造期直接拒绝或生成恒假条件（`1 = 0`），绝不降级放行。
- **字段级投影边界思路**：对医技辅诊（Layer 3）与交班只读期（Layer 1 降级）场景，结合现有窄岗位 DTO schema，可借鉴其“读权限与隐藏/只读字段边界解耦”的设计，确保医技岗位仅见完成当前 `Task`/`ServiceRequest` 所需的最小患者上下文。

### 不应借鉴或不适配（判断）
- **依赖 PostgreSQL `UUID[]` 数组与每资源独立物理表**：Medplum 通过 PostgreSQL 的 `compartments UUID[]` 数组索引与分资源表承载高速 `_compartment` 过滤，不适用于 SQLite 的统一 `fhir_resource` 表。
- **无法原生表达三层动态照护关系与时间窗**：由于 `AccessPolicy.criteria` 禁止链式搜索且缺乏 `now < transfer_time + 72h` 这类动态时间计算表达式，无法直接用静态 `criteria` 串表达“转科后 72 小时只读交班期”或“经活动 `Task` 推导的医技临时访问”，必须辅以关系型授权表/视图而非生搬 FHIR `AccessPolicy` 格式。

---

## 对比表

### 表 1：持久化执行与 Saga 方案对比（对照单进程 Node.js + SQLite 离线部署基线）

| 维度 | DBOS Transact TS (`v5.7.0`) | Restate (`v1.8.1` / SDK `v1.19.0`) | Temporal (`v1.32.2` / SDK `v1.27.0`) | Outbox + 自研签批 Saga（当前基线演进） |
| --- | --- | --- | --- | --- |
| 许可证 | MIT（企业扩展商业） | Server BSL 1.1 / SDK MIT | MIT | 自研（与主仓一致） |
| 部署形态 | 应用库内嵌（单进程） | 独立 Rust 单二进制服务 | 独立 Go 服务 + Web UI + 迁移工具 | 单 Node.js 进程内嵌 |
| SQLite 生产支持 | **否**（TS 版仅支持 Postgres） | 不使用 SQLite（自带 RocksDB + Raft 日志） | **否**（官方明示 SQLite 仅限开发测试） | **原生支持**（共享同一 `better-sqlite3` WAL） |
| 与业务 SQLite 同事务 CAS | 不可用（无 SQLite 后端） | **否**（日志与业务库分属两个存储） | **否**（Event History 与业务库分属两个存储） | **是**（Saga 日志 + 业务命令 CAS 同事务原子提交） |
| 代码模型与限制 | 普通 async 函数注册 Step | 普通 async/await + `ctx.run` / Virtual Object | 严格确定性 Workflow 沙箱 + Activity 分离 | 声明式冻结步骤计划 + 共享 `CommandExecutor` |
| 外部写端口四态对账（`committed`/`rejected`/`ambiguous`/`pending`） | 需自行在 Step 内封装 | 需自行在 `ctx.run` + `TerminalError` 外封装对账状态机 | 需自行用 Activity + 心跳/定时查询封装 | **一等公民**（原生映射 `external-clinical-write` 与原幂等键回执恢复） |
| 单文件备份与离线运维 | 需额外维护 Postgres | 需双份协调备份（SQLite + `restate-data`） | 需额外维护 Postgres/MySQL 与 Server | **单库在线备份 + 统一状态哈希校验** |

### 表 2：细粒度授权方案对比（对照三层照护团队 + 按患者列表 SQL 下推过滤）

| 维度 | OpenFGA (`v1.23.0`) | SpiceDB (`v1.57.1`) | Cedar (`v4.15.0` WASM) | Medplum AccessPolicy (`v5.2.18`) | SQLite 关系授权投影（自研下推） |
| --- | --- | --- | --- | --- | --- |
| 许可证 | Apache-2.0 | Apache-2.0 | Apache-2.0 | Apache-2.0 | 自研 |
| Node.js 单进程内嵌 | **否**（仅 Go 库内嵌 / 独立服务） | **否**（独立 Go gRPC 服务） | **是**（`@cedar-policy/cedar-wasm/nodejs`，零依赖） | 参考模式（强绑其 Postgres Repo） | **是**（同进程同库） |
| SQLite 支持 | Beta（独立 `.db` 文件，非共享业务库） | **否**（仅 PG/CRDB/MySQL/Spanner/`memdb`） | 无存储层（纯内存求值） | **否**（依赖 PG `UUID[]`） | **原生同库同事务** |
| 表达三层照护 + 72h 只读交班期 | **强**（ReBAC + CEL 时间条件元组） | **强**（ReBAC + CEL Caveats） | **强**（ABAC/RBAC + 原生 `datetime`/`duration` + `forbid`） | **弱**（不支持链式搜索与动态时间窗） | **强**（三层规范表/视图 + `expires_at` + `access_mode`） |
| 列表查询过滤（非逐条检查） | `ListObjects`（默认限 1000 条/3s）或拉 `/changes` 建本地索引 | `LookupResources`（无总数，大集慢）或 `CheckBulkPermissions` 或外部 Materialize | 实验性 `isAuthorizedPartial` 返回残余策略，需自写残余 AST→SQL 编译器（`tpe` 未进 WASM） | `addAccessPolicyFilters` 直接拼入主 SQL `WHERE` | 直接 `EXISTS` / `JOIN` 下推 Operational SQLite 主查询 |
| 与临床变更的因果一致性 | 异步双写，易漂移 | 需维护双写 + ZedToken 传递 | 依赖调用方现查现喂实体 | 同库查询强一致 | **同事务强一致**（转科/入科/派单同事务更新授权范围） |

---

## 对目标架构的建议

### 逐项结论总览

| 研究对象 | 采纳结论 | 核心理由 |
| --- | --- | --- |
| **DBOS Transact (TS)** | **不采用（借鉴步级检查点思想）** | TS 版硬依赖 PostgreSQL（`pg`、`LISTEN/NOTIFY`、Advisory Lock），不支持 SQLite；仅借鉴其“同库步级检查点 + 非确定性检测”思想。 |
| **Restate** | **不采用（借鉴 Saga 幂等与错误分层纪律）** | 独立 Rust 服务 + `restate-data` 打破单进程/单 SQLite 文件拓扑与同事务 CAS 原子性，且服务端为 BSL 1.1；仅借鉴“先持久化幂等键与补偿再派发外部写”和 `TerminalError` 分层。 |
| **Temporal** | **不采用（借鉴版本化与超时分层思想）** | 官方明确禁止 SQLite/嵌入式服务用于生产，必须独立部署 Server + PostgreSQL/MySQL；仅借鉴工作流定义版本化与两级超时治理。 |
| **Outbox & Saga 原始资料** | **借鉴思想后自研** | 采用集中式编排（Orchestration）+ 同库 Transactional Outbox，补齐 Pivot 边界划分与语义锁等隔离对策。 |
| **OpenFGA** | **不采用（借鉴 ReBAC 关系与条件有效期模型）** | 需独立 Go 进程且 SQLite 为 beta；双写易漂移；列表查询无法原生 SQL 下推且 `ListObjects` 默认 1000 条截断。 |
| **SpiceDB** | **不采用（借鉴因果一致与反范式物化理念）** | 不支持 SQLite 且需独立 Go gRPC 服务；同样无法原生下推 SQLite 分页与计数。 |
| **Cedar (`@cedar-policy/cedar-wasm`)** | **按需可选采用（仅限单次命令/复杂策略裁决，不用于 SQL 列表过滤）** | 唯一可零中间件内嵌 Node.js 的工业级引擎，支持 `datetime`/`duration` 与 `forbid` 优先；但部分求值在 WASM 中仍为实验性且缺少 SQL 编译器，**不宜承担列表下推过滤**。 |
| **Medplum AccessPolicy** | **借鉴思想后自研** | 借鉴其 Repository 层统一 SQL 注入（`addSecurityFilters`）、Fail-Closed 兜底与字段级裁剪边界；不照搬其 PostgreSQL `UUID[]` 物理模型。 |

---

### 问题 1 深度回答：签批 Saga 应如何演进？各方案缺失的保障点是什么？

**明确结论**：在“单进程 Node.js + SQLite WAL + 院内离线单节点部署”的刚性约束下，**不应直接引入 DBOS、Restate 或 Temporal 任何一方，而应在现有自研签批 Saga 的基础上“借鉴其语义并补齐缺失保障点”**。

#### 为什么不能直接采用外部引擎（外部引擎方案缺失的保障点）
1. **缺失“Saga 日志与业务命令 CAS 同事务原子性”**：被研究系统最核心的工程优势是“在业务命令的同一 SQLite `BEGIN IMMEDIATE` 事务内完成 CAS 栅栏，防止接管时重复开单”。Restate 与 Temporal 都把工作流状态存放在各自独立存储中（RocksDB 或 Postgres），一旦引入，工作流步进与 SQLite 业务写拆成跨库操作，不仅**丧失单事务原子栅栏**，还会在单文件备份/恢复时产生状态割裂。
2. **缺失单进程离线部署兼容性**：DBOS TS 与 Temporal 生产版均强制要求 PostgreSQL/MySQL；Restate 虽为单二进制但增加独立有状态进程、端口、存储目录及 BSL 1.1 许可考量。
3. **缺失面向医院 L3 外部接口的原生“四态对账语义”**：医院老旧 HIS/EMR 写接口常在网络超时后既不明确成功也不支持幂等重试。Restate/Temporal 默认把未捕获异常当作可重试瞬态错误自动重发，若未在应用层显式构建 `ambiguous` 挂起与“按原幂等键查回执”的对账状态机，反而容易放大重复开单风险。

#### 当前自研签批 Saga 缺失的 5 项关键保障点（需借鉴上述资料补齐）
1. **缺失保障 1：跨组执行期间的隔离性保护（缺少 ACID 中的 "I"）**
   - 现状：签批拆成多个短事务组依次提交，组间通过传递版本号防覆盖，但缺乏对中间态的可见性与并发修改约束。
   - 补强方案（借鉴 Garcia-Molina / Richardson）：引入**语义锁（Semantic Lock）**——签批启动首事务为涉及的草稿/变更集写入 `saga_lock_id` / `executing` 状态，阻断同一就诊下的并发手工编辑或二次签批，直到 Saga 到达终态（全部完成、全部回滚或转入人工接管）再释放。
2. **缺失保障 2：内部命令与外部回写（`external-clinical-write`）混编时的枢纽边界（Pivot Transaction）**
   - 现状：“内部命令失败即回滚”仅在全本地命令或尚未触发不可逆外部副作用前成立；一旦某步骤已通过 `external-clinical-write` 发出且结果落入 `ambiguous` 或 `committed`，后续步骤失败时若盲目回滚本地命令，将造成本院库与外部 HIS 临床医嘱/费用账实分裂。
   - 补强方案（借鉴 Richardson & Restate）：
     - 严格编排步骤顺序：**全部本地可校验/可逆内部命令在前 → 枢纽/外部写端口在后**；
     - 遵循 Restate 的**“先落盘幂等键与补偿计划，再发起外部网络调用”**顺序；
     - 外部步骤一旦进入 `ambiguous`，Saga 状态机必须进入**冻结对账态（`reconciling`）**而非自动回滚，仅允许按原幂等键轮询/触发外部回执查询，直至收敛为 `committed`（继续推进或走显式业务撤销单）或 `rejected`（安全触发前序本地补偿）。
3. **缺失保障 3：补偿动作本身的持久性、幂等性与不可中途丢失**
   - 现状：若内部第 3 组失败触发回滚，而进程在回滚第 2 组后崩溃，若回滚进度未同样作为持久步级检查点落库，重启后可能漏回滚第 1 组。
   - 补强方案（借鉴 DBOS/Restate）：补偿步骤与正向步骤共用同一张步级检查点表（记录 `phase: 'forward' | 'compensating'`、每步状态与幂等键），且每条补偿命令自身必须满足幂等并可无限/有界重试至成功，失败超限转入管理员人工干预队列（死信）。
4. **缺失保障 4：接管与恢复时的“僵尸执行者”栅栏（Lease / Fencing Token）**
   - 现状：业务命令内有 CAS 栅栏防重复开单，但针对外部写端口（事务外异步派发）仍需防止“超时被新协程接管后，旧协程滞后唤醒写入过时状态”。
   - 补强方案（借鉴既有 `outbox_event` 的 `lease_owner/lease_version/leased_until`）：每次推进 Saga 状态或写入外部回执结果时，在 SQLite `WHERE saga_id = ? AND lease_version = ?` 校验租约版本号，旧执行者自动失效退出。
5. **缺失保障 5：在途 Saga 的版本冻结（Schema Versioning）**
   - 补强方案（借鉴 Temporal）：在签批落库时不仅记录变更集 ID，还将展开后的**确定性步骤快照（含 `saga_version`、每步 canonical `operationId`、冻结入参哈希与派生幂等键）**固化在表中。即使服务端升级了审批编排逻辑，旧版在途（`pending`/`ambiguous`）Saga 仍按原冻结步骤清单安全完成恢复。

---

### 问题 2 深度回答：三层照护团队授权与按患者列表查询过滤如何落地？

#### 1. 各方案表达三层照护模型的可行性评估
三层模型包含：① 个人责任分配（活跃期可读写 + 转科后 72 小时只读交班期）；② 科室/病区池（当前在科/在病区患者对本科/本病区岗位可见）；③ 按任务关联的医技辅诊访问（仅对存在活动 `ServiceRequest`/`Task` 的患者开放限定读范围与任务执行权）。

- **OpenFGA / SpiceDB**：表达力完全够用（ReBAC 图 + CEL 时间窗条件），但**无法单进程内嵌 Node.js**，且会产生双写同步与列表过滤割裂。
- **Cedar WASM**：可单进程内嵌，RBAC + ABAC + `datetime`/`duration` + `forbid` 表达单次请求的权限裁决非常清晰；但**不保存关系数据、不具备成熟的 SQL 下推编译链**（`isAuthorizedPartial` 仍为实验性、`tpe` 未进 WASM）。
- **Medplum AccessPolicy**：能下推 SQL，但 FHIR `criteria` 语法禁链式搜索、缺时间窗计算，无法直接表达三层动态关系。
- **推荐方案（核心结论）**：**以 Operational SQLite 内同事务维护的“规范化照护访问投影（Care-Scope Projection）”实现 100% SQL 下推列表过滤；将授权裁决拆为清晰两层**：
  1. **数据范围层（Scope / List Filtering — SQL 下推，自研）**：在 Operational SQLite 中维护轻量、强一致的三层访问关系表（或统一物化视图/三张受主模块拥有并经 `kernel` 只读授权视图汇总的表），由业务写命令及 L1/L2 同步端口（`patient-encounter-feed`、`service-request-feed`、`staff-identity`）在**同一 SQLite 事务内**同步维护：
     - `care_personal_assignment(workspace_id, epoch, patient_id, encounter_id, practitioner_id, access_mode /* 'rw' | 'ro-handoff' */, valid_from, valid_until)`（转科时同事务将原责任医生行更新为 `access_mode = 'ro-handoff'`、`valid_until = transfer_time + 72h`，零异步延迟）；
     - `care_org_pool_scope(workspace_id, epoch, patient_id, encounter_id, org_unit_id, ward_location_id, active)`（随入科/转科/出区清床同事务维护）；
     - `care_task_ancillary_scope(workspace_id, epoch, patient_id, task_id, service_request_id, assigned_dept_id, assigned_practitioner_id, active)`（随医技申请开立/受理/完结同事务维护）。
     - 在 Repository 查询构造层借鉴 Medplum `addSecurityFilters()` 模式，统一将授权谓词以参数化 **`EXISTS` 半连接**直接下推至 `Patient`、患者队列及所有按 `patient` 索引的 `fhir_resource` / `fhir_sp_string` 查询中：
       - 对只读列表查询：过滤条件为 `EXISTS (个人责任有效含 <= valid_until) OR EXISTS (所属科室/病区池) OR EXISTS (关联活动医技任务)`；
       - 对写/开单可见范围：仅匹配 `access_mode = 'rw'`（自动排除 `ro-handoff` 72h 交班只读期与仅具辅诊读权的医技人员）；
       - 借助 `(workspace_id, epoch, practitioner_id, valid_until, patient_id)` 等复合索引，既保证单 SQL 得出**精确 `_total`、稳定排序与 keyset `_cursor` 分页**，又杜绝“先查后滤”的时间差与存在性泄漏。
  2. **动作与规则裁决层（Action & Field Policy — 强类型策略模块，或按需可选内嵌 Cedar WASM）**：
     - 列表已被 SQL 下推裁剪到授权患者集合后，对具体单条 Command/读操作（如“处于 72h 只读交班期禁止签发医嘱”、“医技辅诊只读主诉与检查申请而隐藏完整病历与费用”、“L1 旁路模式禁止 `external-clinical-write`”、“临床助手命中硬黑名单或需人工审批”），在单进程内同步裁决。
     - **何时引入 `@cedar-policy/cedar-wasm`**：仅当 `live` 医院现场确实需要**不改代码即可按院区热配置/可形式化审计的策略文本（Policy-as-Data）**时，才引入 `@cedar-policy/cedar-wasm/nodejs` 负责这一层的单点 `isAuthorized` 裁决（传入由上述 SQLite 视图查出的当前患者-操作者关系摘要，而非全院实体图）；若短期内规则集相对固定（三层照护 + 十岗位 + L0.5–L3 接入等级），则**优先使用纯 TypeScript 强类型声明式策略表 + 单元测试**，避免过早引入 WASM 边界序列化与双套 Schema 维护成本。

---

### 被研究系统需要做出的关键架构决策点

1. **决策点 1（签批 Saga 的外部回写边界）**：明确单个签批变更集是否允许“混合多个本地命令 + 多个 `external-clinical-write` 外部写调用”。**建议**：规定单次签批内外部写步骤统一排在全部本地前置校验之后；若支持多条外部回写，必须明确定义“第 1 条外部写已 `committed`、第 2 条被外部 HIS `rejected`”时的临床语义——是发起自动撤销单（若外部 HIS 支持取消接口），还是保留部分成功并生成显式人工处置待办（更符合医院临床安全实践）。
2. **决策点 2（`ambiguous` 外部回执的超时与人工接管 SLA）**：确定 `external-clinical-write` 在 `pending` 状态轮询退避多久后转为 `ambiguous`，以及按原幂等键对账失败多少次后挂起等待医生/管理员人工核对确认，并决定核对期间是否锁定该患者的同类型重复开单。
3. **决策点 3（`sandbox` 与 `live` 下的时间基准统一）**：72 小时只读交班期（`valid_until`）在 `sandbox` 世界需跟随**虚拟时钟（Virtual Clock）**以支持确定性仿真重放，在 `live` 世界需跟随真实服务端 UTC 时钟；必须在授权查询接口中统一注入 `now` 时间戳参数，严禁在 SQLite SQL 中写死 `datetime('now')`。
4. **决策点 4（多端口接入时的授权关系源头归属）**：在 L1/L2 专科轻量切片模式下，患者入转出（`patient-encounter-feed`）、医技申请（`service-request-feed`）与人员科室归属（`staff-identity`）来自医院既有 HIS/LIS/RIS 外部端口而非本院命令。需明确：外部 feed 同步消费端作为上述三张授权投影表的合法写入方（仍遵守一表一主所有权，经 `identity` 模块显式 Port 写入），以及当外部 feed 延迟或缺失时采用 **Fail-Closed** 还是受审计的临时紧急接管（Break-Glass Command）兜底。
5. **决策点 5（是否引入 Cedar WASM 作为策略 DSL）**：需根据产品路线判断未来 12 个月内是否存在“不同合作医院需要独立定制复杂 ABAC 策略文本且要求静态冲突验证”的需求——若无，则坚持纯 TypeScript 策略模块 + SQLite `EXISTS` 下推（零外部引擎）；若有，则将 `@cedar-policy/cedar-wasm/nodejs` 限定在**单请求动作裁决层**，绝不用其实验性部分求值替代 SQLite 列表过滤。

---

## 来源清单

### 持久化执行与 Saga / Outbox
1. DBOS Transact TypeScript 仓库与 v5.7 发布页：https://github.com/dbos-inc/dbos-transact-ts/releases/tag/v5.7
2. DBOS Transact TypeScript `package.json`、`README.md` 与 `src/system_database.ts`：
   - https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/package.json
   - https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/README.md
   - https://raw.githubusercontent.com/dbos-inc/dbos-transact-ts/main/src/system_database.ts
3. DBOS npm 包元数据（`@dbos-inc/dbos-sdk`）：https://registry.npmjs.org/@dbos-inc/dbos-sdk/latest
4. DBOS 官方架构与配置文档（TS vs Python）：
   - https://docs.dbos.dev/architecture
   - https://docs.dbos.dev/typescript/reference/configuration
   - https://docs.dbos.dev/python/reference/configuration
5. Restate 服务端与 TypeScript SDK 仓库、许可证及发布页：
   - https://github.com/restatedev/restate/releases/tag/v1.8.1
   - https://raw.githubusercontent.com/restatedev/restate/main/LICENSE
   - https://github.com/restatedev/sdk-typescript/releases/tag/v1.19.0
   - https://raw.githubusercontent.com/restatedev/sdk-typescript/main/README.md
   - https://registry.npmjs.org/@restatedev/restate-sdk/latest
6. Restate 官方架构、Saga 与数据库指南：
   - https://docs.restate.dev/server/overview.md
   - https://docs.restate.dev/guides/sagas.md
   - https://docs.restate.dev/guides/databases.md
7. Temporal 服务端与 TypeScript SDK 仓库、许可证及发布页：
   - https://github.com/temporalio/temporal/releases/tag/v1.32.2
   - https://github.com/temporalio/temporal/blob/main/LICENSE
   - https://raw.githubusercontent.com/temporalio/temporal/main/docs/architecture/README.md
   - https://raw.githubusercontent.com/temporalio/temporal/main/common/persistence/sql/sqlplugin/sqlite/db.go
   - https://github.com/temporalio/sdk-typescript/releases/tag/v1.27.0
   - https://registry.npmjs.org/@temporalio/workflow/latest
8. Temporal 官方自托管、嵌入式服务端与 TS SDK 文档：
   - https://docs.temporal.io/self-hosted-guide/small-deployment.md
   - https://docs.temporal.io/self-hosted-guide/embedded-server.md
   - https://docs.temporal.io/workflow-definition.md
   - https://docs.temporal.io/develop/typescript/workflows/timeouts.md
9. Outbox 与 Saga 权威原始资料：
   - https://microservices.io/patterns/data/transactional-outbox.html
   - https://microservices.io/patterns/data/saga.html
   - https://dblp.org/rec/conf/sigmod/Garcia-MolinaS87 （Garcia-Molina & Salem, SIGMOD '87）
   - https://www.cidrdb.org/cidr2007/papers/cidr07p15.pdf （Pat Helland, CIDR 2007）

### 细粒度授权
10. Google Zanzibar 2019 论文出版页与 PDF：
    - https://www.usenix.org/conference/atc19/presentation/pang
    - https://www.usenix.org/system/files/atc19-pang.pdf
    - https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/
11. OpenFGA 仓库、源码、SDK 与官方文档：
    - https://github.com/openfga/openfga/releases/tag/v1.23.0
    - https://raw.githubusercontent.com/openfga/openfga/main/README.md
    - https://raw.githubusercontent.com/openfga/openfga/main/pkg/storage/sqlite/sqlite.go
    - https://registry.npmjs.org/@openfga/sdk/latest
    - https://openfga.dev/docs/getting-started/setup-openfga/configure-openfga.md
    - https://openfga.dev/docs/modeling/conditions.md
    - https://openfga.dev/docs/interacting/relationship-queries.md
    - https://openfga.dev/docs/interacting/search-with-permissions.md
12. SpiceDB 仓库、许可证、SDK 与官方文档：
    - https://github.com/authzed/spicedb/releases/tag/v1.57.1
    - https://raw.githubusercontent.com/authzed/spicedb/main/LICENSE
    - https://raw.githubusercontent.com/authzed/spicedb/main/README.md
    - https://registry.npmjs.org/@authzed/authzed-node/latest
    - https://authzed.com/docs/spicedb/concepts/datastores
    - https://authzed.com/docs/spicedb/modeling/protecting-a-list-endpoint
13. Cedar 与 `@cedar-policy/cedar-wasm` 仓库、源码、npm 元数据与官方文档：
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/LICENSE
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/README.md
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-policy/Cargo.toml
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-policy/experimental_warning.md
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-policy/src/ffi/is_authorized.rs
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/Cargo.toml
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/README.md
    - https://raw.githubusercontent.com/cedar-policy/cedar/main/cedar-wasm/src/lib.rs
    - https://registry.npmjs.org/@cedar-policy/cedar-wasm/latest
    - https://docs.cedarpolicy.com/policies/syntax-datatypes.html
14. Medplum AccessPolicy 仓库、源码与官方文档：
    - https://github.com/medplum/medplum/releases/tag/v5.2.18
    - https://raw.githubusercontent.com/medplum/medplum/main/LICENSE.txt
    - https://registry.npmjs.org/@medplum/core/latest
    - https://www.medplum.com/docs/access/access-policies
    - https://raw.githubusercontent.com/medplum/medplum/main/packages/server/src/fhir/accesspolicy.ts
    - https://raw.githubusercontent.com/medplum/medplum/main/packages/server/src/fhir/repo.ts

### 被研究系统只读背景输入（本地文件）
- [system.md](../architecture/system.md)
- [storage.md](../architecture/storage.md)
- [security-and-reliability.md](../architecture/security-and-reliability.md)
- [architecture-reference-decisions.md](architecture-reference-decisions.md)
- [2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md](2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md)
