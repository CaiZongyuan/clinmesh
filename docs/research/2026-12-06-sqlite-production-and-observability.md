# R4 研究报告：SQLite 生产化与可观测性一手资料对标研究

核验日期：2026-12-06；证据范围：各项目官方文档、GitHub 官方仓库源码与发行说明（`sqlite.org`、`litestream.io`、`fly.io/docs/litefs`、`utelle.github.io/SQLite3MultipleCiphers`、`docs.turso.tech`、`opentelemetry.io`、`langfuse.com` 及对应 GitHub 仓库），均于核验日只读抓取原文；仅通过搜索摘要读取、未能直取原文的条目在文中显式标注“仅据搜索摘要，未读原文”，未能核验处标注“未核实”。

收录前抽查：Litestream `db.go` 仅导入 `modernc.org/sqlite` 并在 DSN 设置 `wal_autocheckpoint(0)`；恢复文档写明 v0.5.0+ 不再支持 Age 加密、默认不覆盖已存在的非空数据库（`-force` 可覆盖）；SQLite 当前发行版为 3.54.1（2026-10-16），均与报告一致。

---

## 1. SQLite（WAL、并发、单写者、`BEGIN IMMEDIATE`、`busy_timeout`、在线备份 API 与 `VACUUM INTO`）

- **版本与许可证**
  - SQLite 当前稳定发行版：`3.54.1`（发布日期 2026-10-16；核验日期 2026-12-06）。来源：https://www.sqlite.org/releaselog/current.html
  - 许可证：Public Domain（公有领域）。来源：https://www.sqlite.org/copyright.html
  - 配套 Node.js 同步驱动 `better-sqlite3`（对照基线）：当前稳定版 `v13.2.0`（仓内现状为 `13.0.3`），MIT 许可证。来源：https://github.com/WiseLibs/better-sqlite3/releases/tag/v13.2.0 、https://raw.githubusercontent.com/WiseLibs/better-sqlite3/master/LICENSE

- **架构要点（事实）**
  - **WAL 并发与单写者边界**：WAL 模式下读不阻塞写、写不阻塞读，但任意时刻全库仍仅允许单一写事务；每个读事务启动时记录 WAL 中最后一个已提交帧作为 `end mark`，只读取该标记之前的快照。WAL 依赖共享内存（`-shm`）承载 `wal-index`，所有连接必须位于同一台主机且不支持网络文件系统。来源：https://www.sqlite.org/wal.html
  - **Checkpointing、WAL 膨胀与 `synchronous`**：默认在 WAL 达到 1000 页（约 4 MB）时自动触发 checkpoint（`wal_autocheckpoint`）；正常 checkpoint 仅从头复用而不截断 `-wal`（除非配置 `journal_size_limit`）。若存在长读事务阻塞 `end mark` 或持续写入压制 checkpoint，WAL 会无限制增长并导致读性能随 WAL 尺寸线性退化。`PRAGMA synchronous = NORMAL` 在 WAL 模式下仅在 checkpoint 时执行 `fsync()`，断电不破坏数据库一致性但可能丢失尚未 checkpoint 的最近事务；`FULL` 则在每次提交时刷盘。来源：https://www.sqlite.org/wal.html
  - **WAL 下的 `SQLITE_BUSY` 特殊情形**：即使在 WAL 模式下，查询仍可能收到 `SQLITE_BUSY`（例如其他连接处于 `EXCLUSIVE` 锁模式、最后一个连接关闭时短时获取排他锁清理 `-wal`/`-shm`、或锁升级冲突）。来源：https://www.sqlite.org/wal.html
  - **`BEGIN DEFERRED` vs `BEGIN IMMEDIATE` 与 `busy_timeout`**：默认 `BEGIN` 等价于 `BEGIN DEFERRED`，在首次语句执行前不真正开事务；若先读后写尝试从读事务升级为写事务且期间已有其他写者提交，升级失败并**直接返回 `SQLITE_BUSY`**（死锁避免，无法靠重试当前快照解决）。`BEGIN IMMEDIATE` 在事务启动时即申请写锁，若遇其他写者则进入 `busy_timeout` 等待队列；在 WAL 模式下 `BEGIN IMMEDIATE` 与 `BEGIN EXCLUSIVE` 语义相同。`sqlite3_busy_timeout(db, ms)` 在表/库被锁时分段休眠累计至至少 `ms` 毫秒后仍拿不到锁才返回 `SQLITE_BUSY`。来源：https://www.sqlite.org/lang_transaction.html 、https://www.sqlite.org/c3ref/busy_timeout.html
  - **在线备份 API（Online Backup API）**：通过 `sqlite3_backup_init` / `sqlite3_backup_step` / `sqlite3_backup_finish` 分页增量拷贝，允许源库继续读写；但如果备份休眠期间**其他连接**向源库写入，SQLite 会检测到变更并**重头重启备份过程**（同一进程同一连接 `pDb` 写入时可同步更新目标库并继续，无需重启）。来源：https://www.sqlite.org/backup.html 。在 `better-sqlite3` 中，`db.backup(destination)` 封装了该 API 并明确提示：若不同连接在备份期间写入，备份将被强制重启，建议单一写连接或低写入窗口执行。来源：https://raw.githubusercontent.com/WiseLibs/better-sqlite3/master/docs/api.md
  - **`VACUUM INTO`**：自 SQLite `3.27.0` 起提供，将实时库以事务一致快照写入指定新文件（目标文件必须不存在或为空）。官方文档对比指出：`VACUUM INTO` 产出体积最小、碎片整理且清除已删除数据残留，文件系统 I/O 更少；但需要高达原库两倍的磁盘可用空间且 CPU 开销高于在线备份 API，且不可像 `sqlite3_backup_step` 那样分片让步。来源：https://www.sqlite.org/lang_vacuum.html

- **值得借鉴（判断）**
  - 系统现有 `SqliteUnitOfWork` 与 `CommandExecutor` 已采用 `WAL + foreign_keys=ON + busy_timeout=5000 + BEGIN IMMEDIATE`（见 [storage.md](../architecture/storage.md)），与 SQLite 官方最佳实践一致；在向 `live` 单节点演进时，应把 **`BEGIN IMMEDIATE` 规则推广为全仓硬约束**（包括 `OutboxDispatcher`、后台到期扫描、提案预演与 `pi-durable` 写路径，严禁任何“先读后写”的 `BEGIN DEFERRED`）。
  - 需特别留意仓内**多连接并发写对 `db:backup` 的影响**：现有架构中 `pi-durable` 通过独立 `better-sqlite3` 连接打开同一 `.data/clinmesh.sqlite`（见 [storage.md](../architecture/storage.md)）。依据 SQLite Online Backup API 与 `better-sqlite3` `.backup()` 文档，若主连接正在执行 `db:backup` 而 `pi-durable` 连接同时写入 `pi_*` 表，在线备份会被强制重启甚至在持续对话下活锁。针对冷备份/归档场景，`VACUUM INTO`（以只读事务抓一致快照、不因其他连接写入而重启）或将 `pi_*` 拆入独立 SQLite 文件，均能消除该重启风险。
  - 为防止科室持续在线导致 WAL 无界增长，应在连接初始化增加 `PRAGMA journal_size_limit`（如 `67108864` / 64 MiB）并在 `live` 模式下默认使用 `PRAGMA synchronous = FULL`（宁牺牲极少量本地 NVMe 提交延迟，换取断电零已提交事务丢失）。

- **不应借鉴或不适配（判断）**
  - 不应将 `Operational SQLite` 放在 NFS/SMB 等网络共享卷上以图“共享存储高可用”，官方明确指出 WAL 不支持网络文件系统。
  - 不应把 `VACUUM INTO` 当作秒级高频增量备份机制（每次全量重写且占用 2 倍空间），它更适合小时级/日级全量紧凑快照与出库归档。

---

## 2. Litestream

- **版本与许可证**
  - 当前稳定发行版：`v0.5.19`（发布日期 2026-12-02；核验日期 2026-12-06）。来源：https://github.com/benbjohnson/litestream/releases/tag/v0.5.19
  - 许可证：Apache License 2.0。来源：https://github.com/benbjohnson/litestream/blob/main/LICENSE （经 GitHub API `spdx_id: Apache-2.0` 与 README badge 核验：https://raw.githubusercontent.com/benbjohnson/litestream/main/README.md ）

- **架构要点（事实）**
  - **引擎与存储格式（v0.5.x 重大演进）**：Litestream 以独立后台进程（sidecar/systemd 服务）运行；`v0.5.0+` 将原 `v0.3.x` 的原始 WAL 段与 `mattn/go-sqlite3` 切换为基于 **LTX（Litestream Transaction Log）** 文件格式与纯 Go SQLite 驱动 `modernc.org/sqlite`。来源：https://litestream.io/how-it-works/ 、https://litestream.io/docs/migration/ 、https://raw.githubusercontent.com/benbjohnson/litestream/main/db.go
  - **接管 Checkpointing 机制**：Litestream 持有一个长读事务阻止其他进程重启 WAL，并用自带 `modernc.org/sqlite` 打开数据库执行 `PRAGMA wal_autocheckpoint(0)`、`PRAGMA journal_mode = wal`、`PRAGMA page_size` 及周期性 `PRAGMA wal_checkpoint(...)`（需短暂获取写锁，因此官方要求业务连接设置 `PRAGMA busy_timeout = 5000`）。新写入的 WAL 页被打包为带单调递增 `TXID` 和校验和的 LTX 文件（单个 TXID 可跨多个 SQLite 写事务；单次追赶超过默认 `max-sync-wal-bytes` 64 MiB 时按事务边界切分）。来源：https://litestream.io/how-it-works/ 、https://litestream.io/tips/ 、https://raw.githubusercontent.com/benbjohnson/litestream/main/db.go
  - **复制目标（含离线/院内场景）**：每个数据库支持复制到单一副本目标，支持本地文件路径 `file://`（可用于本机第二块独立物理盘或挂载的院内备份卷）、SFTP、S3 兼容存储（如院内 MinIO / RustFS）、WebDAV、NATS JetStream 及主流云对象存储。来源：https://litestream.io/reference/config/ 、https://litestream.io/guides/file/
  - **RPO / RTO 与恢复流程**：采用异步复制，默认每 `1 秒` 向副本同步一次增量变更，因此灾难宕机下的理论数据丢失窗口（RPO）约为秒级（优雅停机时会在退出前尝试冲刷全部未同步 WAL；同步复制仍在路线图未实现）。默认每 `24h` 生成一次全量快照并保留 `24h`，高频写库官方建议缩短 `snapshot.interval`（如 `1h`）以压缩恢复时需重放的 LTX 数量从而缩短 RTO。恢复命令 `litestream restore -o <target> <db_or_url>` 支持按默认最新状态或 `-txid` / 时间点（PITR）恢复，且拒绝覆盖已存在文件，默认 8 路并发下载（`-parallelism 8`）。来源：https://litestream.io/tips/ 、https://litestream.io/reference/restore/
  - **加密限制（关键约束）**：
    1. **客户端 `age` 加密在 `v0.5.0+` 已不可用**，官方明确标注 v0.5.0+ 移除了 v0.3.x 的 `age` 加密支持，也无法直接恢复旧版 `age` 加密副本（仅支持 S3 服务端加密如 SSE-C/SSE-KMS，每页客户端加密仍在未来计划中）。来源：https://litestream.io/reference/restore/ ；补充细节见搜索摘要（仅据搜索摘要，未读原文）：https://litestream.io/docs/migration/
    2. **与 SQLCipher / SQLite3 Multiple Ciphers 互斥**：经直接核验源码 `db.go`（L27 固定导入 `"modernc.org/sqlite"`，并对目标库执行 `PRAGMA journal_mode = wal`、`PRAGMA page_size`、`PRAGMA wal_checkpoint`），标准 Litestream 进程无法解密 SQLCipher 或 SQLite3 Multiple Ciphers 加密的库文件，因此无法直接与数据库内页级加密联用。来源：https://raw.githubusercontent.com/benbjohnson/litestream/main/db.go

- **值得借鉴（判断）**
  - 对于 `live` 单节点院内离线部署，若采用 **OS 级全盘/卷级加密（LUKS/dm-crypt）** 而非 SQLite 文件内加密，Litestream 是将 `Operational SQLite`（以及 `Data Catalog SQLite`）的 RPO 从“小时级定时备份”直接压低到 **1–5 秒**且零引入外部数据库集群的最优单二进制组件；其 `file://`（异盘）、`sftp://`（院内备份机）或 S3 兼容协议（恰好复用现有 `BlobStorePort` 所对接的 MinIO/RustFS 体系）与院内离线环境高度契合。
  - Litestream 的 `restore` 默认不覆盖已存在的非空数据库文件（需显式 `-force`）的安全策略，天然契合本系统现有 `db:restore` 的安全模型：恢复时可先由 `litestream restore -o /tmp/candidate.sqlite ...` 拉取 PITR 候选文件，再强制交由本系统 `db:restore` 执行 `integrity_check`、`foreign_key_check` 以及 **`registration_number_authority` 按日门诊号高水位合并**（避免回档重号，见 [storage.md](../architecture/storage.md)）。

- **不应借鉴或不适配（判断）**
  - 若项目决定在 `live` 节点采用 **SQLCipher 或 `better-sqlite3-multiple-ciphers` 应用层库内加密**，则**不可直接套用标准 Litestream**（源码证实其内嵌未加密驱动需打开库执行 PRAGMA 与 checkpoint）。
  - Litestream 不应作为多实例并发写或多活主备方案使用；其只读 VFS / follow mode（`restore -f`）虽可供只读分析节点消费，但本系统 `live` 单节点架构已明确单实例运行，无需引入复杂只读从节点。
  - 注意 `v0.5.x` 仓库 README 仍挂有 `status-beta` 徽章，且不再内置 `age` 副本端加密；若备份落盘在院内共享 SFTP/NAS 上，必须额外保证目标盘加密或传输/服务端加密。

---

## 3. LiteFS

- **版本与许可证**
  - 当前发行版：`v0.5.14`（发布日期 2025-04-22；核验日期 2026-12-06，距核验日已逾 19 个月无新发行版）。来源：https://github.com/superfly/litefs/releases/tag/v0.5.14
  - 许可证：Apache License 2.0。来源：https://raw.githubusercontent.com/superfly/litefs/main/LICENSE

- **架构要点（事实）**
  - **定位与机制**：基于 Linux FUSE 的透传文件系统，拦截 SQLite 文件写入以识别事务边界，并按事务记录为 LTX 文件复制到多节点集群；通过租约（static 或 Consul）选举单一 Primary 与多个只读 Replica。来源：https://raw.githubusercontent.com/superfly/litefs/main/README.md 、https://fly.io/docs/litefs/
  - **当前维护状态与官方警告**：
    - GitHub 仓库未被归档（not archived），README 仍称 `beta` 状态且尚未完整通过 SQLite TCL 测试套件（如数据库删除未实现）。来源：https://raw.githubusercontent.com/superfly/litefs/main/README.md
    - 最近一次 release `v0.5.14` 停留在 **2025-04-22**（仅修改 GitHub release token 权限）。来源：https://github.com/superfly/litefs/releases/tag/v0.5.14 ；近一年主干提交频率因 GitHub Atom 抓取返回空列表，具体最近 commit 日期**未核实**。
    - Fly.io 官方文档首页醒目标注警告：**“Important: LiteFS is outside our scope of support. We are not able to provide support or guidance for it. Use with caution.”** 同时官方已关停托管备份服务 LiteFS Cloud（原 `/docs/litefs/cloud-backup/` 页面已 404；关停事实另见搜索摘要，仅据搜索摘要，未读原文）。来源：https://fly.io/docs/litefs/

- **值得借鉴（判断）**
  - 其底层 LTX 事务日志格式已被同作者（Ben Johnson）整合回 Litestream `v0.5.x`，因此本系统只需评估 Litestream 即可继承 LTX 的收益，无需引入 LiteFS。

- **不应借鉴或不适配（判断）**
  - **完全不适配目标架构**：① 目标形态是院内网单节点部署、不支持多副本，而 LiteFS 是为跨节点集群读扩展设计的 FUSE 文件系统；② FUSE 拦截层引入内核态/用户态切换开销、容器特权依赖（`/dev/fuse`）及更高故障复杂度；③ 上游发布长期停滞（2025-04 后无版本）且 Fly.io 官方明确声明“不在支持范围内”，用于医院 `live` 生产基线存在严重维护断档风险。

---

## 4. SQLCipher

- **版本与许可证**
  - 当前稳定发行版：`v4.21.0`（发布日期 2026-12-01，基于 SQLite `3.54.1`；另有 `5.0.0-rc` 预发布方向见搜索摘要，具体 5.0 正式发布时间未核实；核验日期 2026-12-06）。来源：https://github.com/sqlcipher/sqlcipher/releases/tag/v4.21.0 、https://raw.githubusercontent.com/sqlcipher/sqlcipher/master/CHANGELOG.md
  - 许可证：**Community Edition 为 BSD-3-Clause**（须在产品文档/界面保留 Zetetic 版权声明）；Commercial / Enterprise Edition 由 Zetetic LLC 商业授权（含官方预编译包、性能优化与企业支持）。来源：https://raw.githubusercontent.com/sqlcipher/sqlcipher/master/LICENSE.md ；商业版权益见搜索摘要（仅据搜索摘要，未读原文）：https://www.zetetic.net/sqlcipher/

- **架构要点（事实）**
  - **全库页级透明加密**：作为 SQLite 独立分支，对数据库文件 100% 数据页执行透明加解密、篡改检测与内存清零，支持多种底层加密提供者（如 OpenSSL / CommonCrypto）；官方 README 宣称在许多操作上加密开销低至 5%–15%。来源：https://raw.githubusercontent.com/sqlcipher/sqlcipher/master/README.md
  - **默认密码学参数（4.x）**（仅据搜索摘要，未读原文，因 `zetetic.net` 页面抓取返回空正文）：默认采用 256-bit AES-CBC 页级加密、HMAC-SHA512 页完整性校验、PBKDF2-HMAC-SHA512 密钥派生（默认 `256,000` 次迭代）以及 `4096` 字节页大小。来源：https://www.zetetic.net/sqlcipher/
  - **与 `better-sqlite3` 的集成方式**：原生 `better-sqlite3` 打包的是官方无加密 SQLite amalgamation，不内置 SQLCipher；要在 Node.js 中使用官方 SQLCipher，必须自行用 C/C++ 工具链针对 SQLCipher 源码与 OpenSSL 重编原生插件，或改用 `@journeyapps/sqlcipher` 等异步 `node-sqlite3` 生态绑定（与 `better-sqlite3` 同步事务 API 不兼容）。

- **值得借鉴（判断）**
  - SQLCipher 4.x 的页级加密格式已成为行业事实标准（被 DB Browser for SQLite 等工具广泛支持），其“全文件加密 + 页级 HMAC 完整性校验 + 原始 256-bit 十六进制密钥免重复 PBKDF2 派生”的工程模式，适用于要求数据库文件脱机即不可读（防直接拷走 `.sqlite` / 备份文件泄露）的场景。
  - 若采用应用层 SQLite 加密，在 `live` 节点应采用**原生 256-bit 随机主密钥（raw hex key）**而非人类口令，避免每次新建连接（如 `db:verify`、CLI 或独立连接）都触发 256,000 次 PBKDF2 迭代造成数百毫秒冷启动延迟。

- **不应借鉴或不适配（判断）**
  - **不建议直接自行编译维护 `sqlcipher + better-sqlite3` 自定义原生构建链**：Node.js 版本升级与 Linux/Windows 院内离线环境构建维护成本高；且如前所述，采用库内加密会阻断标准 Litestream 持续 WAL 复制。
  - 如果确实需要应用层 SQLite 加密并兼容 SQLCipher 4 格式，使用后述 MIT 许可且自带 N-API 预编译产物的 `better-sqlite3-multiple-ciphers`（开启 `PRAGMA cipher='sqlcipher'; PRAGMA legacy=4;`）在工程维护性上远优于手编官方 SQLCipher。

---

## 5. SQLite3 Multiple Ciphers 与 `better-sqlite3-multiple-ciphers`

- **版本与许可证**
  - `utelle/SQLite3MultipleCiphers`：当前稳定发行版 `v2.7.1`（核验日期 2026-12-06），MIT 许可证。来源：https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.7.1 、https://raw.githubusercontent.com/utelle/SQLite3MultipleCiphers/main/LICENSE
  - `m4heshd/better-sqlite3-multiple-ciphers`：当前稳定发行版 `v13.2.0`（内嵌 `better-sqlite3 13.2.0` + `SQLite 3.54.1` + `SQLite3 Multiple Ciphers 2.7.1`；要求 `node >= 22`；核验日期 2026-12-06），MIT 许可证。来源：https://github.com/m4heshd/better-sqlite3-multiple-ciphers/releases/tag/v13.2.0 、https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/README.md 、https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/package.json 、https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/LICENSE

- **架构要点（事实）**
  - **VFS 垫片架构与 8 种加密方案**：`SQLite3MultipleCiphers` 通过注册 VFS shim（不修改 SQLite 核心算法，零外部加密库强依赖）为公有领域 SQLite 提供透明加密，支持 8 种密码方案：默认 `sqleet`（ChaCha20-Poly1305 AEAD + PBKDF2 + 每库/每页随机 nonce）、兼容 `SQLCipher`（AES-256-CBC + SHA1/256/512 HMAC）、`AES-256-GCM`（AES-GCM-SIV / XAES-256-GCM + Argon2id/PBKDF2）、`Ascon-128`、`AEGIS` 以及历史兼容的 `wxSQLite3` 与 `RC4`。来源：https://utelle.github.io/SQLite3MultipleCiphers/ 、https://utelle.github.io/SQLite3MultipleCiphers/docs/ciphers/cipher_overview/
  - **WAL、`PRAGMA rekey` 与 `VACUUM INTO` 的约束**（仅据搜索摘要，未读原文）：
    - 自 `v2.4.0` 起已支持在 WAL 模式下对**已加密库**执行 `PRAGMA rekey`（换钥或解密），但 WAL 模式下无法更换文件头 salt（将复用原 salt）；而对**明文库执行首次加密**时仍须先切离 WAL 模式。
    - 使用 `VACUUM INTO 'file:...?key=...'` 更改加密参数或页大小时，**数据库不能处于 WAL 模式**。来源：https://utelle.github.io/SQLite3MultipleCiphers/docs/faq/faq_overview/
  - **`better-sqlite3-multiple-ciphers` 兼容性与分发**：作为 `better-sqlite3` 的 drop-in 替代品，保持完全相同的同步 API 与 ESM 导出，额外提供 `db.pragma("key='...'")`、`db.pragma("rekey='...'")`、`db.pragma("cipher='sqlcipher'")` 以及二进制 `key(Buffer)` / `rekey(Buffer)` 方法；通过 `node-addon-api` 提供预编译二进制包（覆盖 `linux-x64`、`linux-arm64`、`linuxmusl-x64`、`linuxmusl-arm64`、`darwin-*`、`win32-*`）。来源：https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/README.md 、https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/package.json

- **值得借鉴（判断）**
  - 与本系统技术栈的贴合度极高：仓内 `apps/server` 已使用 `better-sqlite3@13.0.3` + `drizzle-orm@0.45.2` + Node ESM；若产品决策要求**应用层/文件级透明加密**（例如医院不提供宿主 OS 盘加密，或运维必须直接拷贝加密态 `.sqlite` 离线归档），`better-sqlite3-multiple-ciphers@13.2.0` 几乎是零业务代码改造的平滑替换，且保留 `SqliteUnitOfWork`、`CommandExecutor`、`FhirRepository` 全部同步短事务语义与 Drizzle 驱动兼容。
  - 支持在 `sandbox` 世界关闭加密（不调用 `PRAGMA key`，保持普通 SQLite 便于调试与评测），仅在 `live` 世界启动时从宿主环境变量/密钥文件注入 `key(Buffer)`；且与 SQLCipher 4 格式互操作（`cipher='sqlcipher'` + `legacy=4`）便于应急排查。

- **不应借鉴或不适配（判断）**
  - **单人维护总线因子（Bus Factor）风险**：`better-sqlite3-multiple-ciphers` 由个人维护者（`m4heshd`）跟进上游 `better-sqlite3` 与 `SQLite3MultipleCiphers` 发版，虽当前紧跟到 `13.2.0` / `3.54.1`，但长期供应链保障弱于官方 SQLite + OS 级加密。
  - **与 Litestream 冲突**：加密后的 `-wal` 和主库文件无法被标准 Litestream 打开和 checkpoint；若选择它，必须放弃 Litestream 并改用进程内受控备份（如停写窗口/单连接 `.backup()` 或非 WAL 转换快照）。
  - 注意 `better-sqlite3-multiple-ciphers` v13.2.0 要求 `node >= 22`，需与目标院内服务器 Node LTS 基线对齐；另外 `db:backup` 备份出的文件是否保持加密需按其 `.backup()` 行为实测确认（**未核实** `better-sqlite3-multiple-ciphers` 中 `.backup()` 对已加密源库输出目标文件是密文还是明文，落地前须单测验证）。

---

## 6. libSQL / Turso 嵌入式副本（仅作对照）

- **版本与许可证**
  - `tursodatabase/libsql`：最新稳定服务端发行版 `libsql-server-v0.24.32`（发布日期 2025-02-14；核验日期 2026-12-06）。来源：https://github.com/tursodatabase/libsql/releases/tag/libsql-server-v0.24.32
  - 许可证：MIT License。来源：https://raw.githubusercontent.com/tursodatabase/libsql/main/LICENSE.md

- **架构要点（事实）**
  - **嵌入式副本（Embedded Replicas）工作机制**：应用在本地持有只读 SQLite 副本文件实现微秒级本地读；默认情况下**所有写操作（含读写混合事务）均通过网络转发至远端主库（Turso Cloud 或自托管 `sqld`）执行**，写成功后本地副本自动拉取该次写入以保证单客户端 `read-your-writes`，其他副本按周期（`syncInterval`）或显式 `sync()` 同步。支持 `encryptionKey` 静态加密与可选 `offline: true` 本地写模式。来源：https://docs.turso.tech/features/embedded-replicas/introduction
  - **上游路线演进**：Turso 官方文档明确标注：Embedded Replicas 虽仍在生产支持，但**对需要同步的新项目，官方已改推基于新 Rust 引擎（Turso Database）与逻辑 CDC 的 `Turso Sync`**，不再以页级复制的 Embedded Replicas 作为新架构首选；同时 `libsql-server` 自 2025-02 后未见新正式 release。来源：https://docs.turso.tech/features/embedded-replicas/introduction 、https://github.com/tursodatabase/libsql/releases/tag/libsql-server-v0.24.32

- **值得借鉴（判断）**
  - 仅作为架构边界对照：其本地读 + 写转发模型再次印证——如果主写库不在本机，写事务必然受网络 RTT 影响且破坏本地同步短事务模型；反向强化了本系统在院内单节点坚持“单进程本地 `better-sqlite3` 同步写”的合理性。

- **不应借鉴或不适配（判断）**
  - **明确不采用**：① 本系统目标形态是单节点本地直写，不存在“多区域边缘节点同步云端主库”的拓扑；② `@libsql/client` 是异步驱动，强行替换将破坏现有 `SqliteUnitOfWork` 同步短事务与单写者锁模型（且引入 `sqld` 额外常驻进程）；③ 上游正从 `libsql-server` / 页级 Embedded Replicas 转向新的 `Turso Sync`，现在引入将面临路线迁移风险。

---

## 7. OpenTelemetry JavaScript

- **版本与许可证**
  - 当前稳定发行版：`v3.1.2`（发布日期 2026-12-02；`@opentelemetry/api` 为 `1.10.0`；`v3.0.0` 起将最低 Node.js 要求提升至 `>=22.15.0`，移除了旧 `@opentelemetry/sdk-trace-node` 并整合为 `@opentelemetry/sdk-trace`，全面提供双 CJS/ESM `exports` 映射；核验日期 2026-12-06）。来源：https://github.com/open-telemetry/opentelemetry-js/releases/tag/v3.1.2 、https://github.com/open-telemetry/opentelemetry-js/releases/tag/v3.0.0 、https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/api/package.json
  - 许可证：Apache License 2.0。来源：https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/README.md

- **架构要点（事实）**
  - **三类信号稳定性状态（重要一手差异核验）**：
    - `opentelemetry-js` 主仓库 `README.md`（对应 `v3.1.2`）的 Feature Status 表格明确声明：**Tracing（API Stable / SDK Stable）、Metrics（API Stable / SDK Stable）、Logs（API Stable / SDK Stable）**；`@opentelemetry/sdk-logs` 已从 `experimental/` 毕业迁入稳定目录 `packages/sdk-logs/`（版本 `3.1.2`）。来源：https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/README.md 、https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/packages/sdk-logs/package.json
    - 但官网文档页 `opentelemetry.io/docs/languages/js/` 截至核验日仍滞后显示 `Traces: Stable | Metrics: Stable | Logs: Development`。浏览器端客户端自动埋点仍标记为 `experimental`。来源：https://opentelemetry.io/docs/languages/js/
  - **架构解耦**：API（`@opentelemetry/api`，稳定 `1.x`，提供无依赖 no-op 默认实现）与 SDK/Exporter 严格分离；不配置任何外部 Collector 时，仅依赖 API 几乎零运行开销，且可通过 OTLP/HTTP 或 OTLP/gRPC 对接任意标准后端。来源：https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/README.md

- **值得借鉴（判断）**
  - 非常适合作为本系统唯一的可观测性埋点基座：
    - 在 `apps/server/src/kernel/`（`CommandExecutor`、`SqliteUnitOfWork`、`OutboxDispatcher`）与 11 个外部对接窄端口边界、以及 `agent-runtime`（`pi-durable` 会话、提案生成与签批后 Saga 执行）中，直接面向稳定的 `@opentelemetry/api` 手工埋点（Tracing + Metrics）。
    - 将现有 `X-Correlation-Id`、`requestId`、`auditId`、`outbox_event.id` 与 OTel `trace_id` / `span_id` 双向绑定，立刻打通“HTTP 请求 → 11 个窄端口外部调用 → `pi-durable` 思考/工具调用 → 医生签批 Saga → 既有业务 Command → SQLite 写锁耗时”的全链路追踪。
    - `sandbox` 与未接 Collector 的极简 `live` 节点可零外部依赖运行（SDK 未启用时自动 no-op 或仅导出到本机文件/Prometheus 端点），需要深度排障时通过环境变量开启 OTLP 导出即可。

- **不应借鉴或不适配（判断）**
  - 不应盲目开启全套 `auto-instrumentations-node` 黑盒猴子补丁（ESM 下钩子脆弱、易产生高噪音 Span，且对同步 `better-sqlite3` C++ 绑定本身无自动追踪价值）；核心路径（Hono 中间件、CommandExecutor、SqliteUnitOfWork、11 个窄端口、pi-durable）应采用**显式、薄而确定的手工 Span 与 Metric 埋点**。
  - 前端 SPA（`apps/web`）暂不建议接入 OTel Browser SDK（官方仍标实验态且增加包体积）；前后端串联沿用 HTTP `traceparent` / `X-Correlation-Id` 即可。

---

## 8. OpenTelemetry GenAI 语义约定

- **版本与许可证**
  - 独立仓库与当前发行版：OpenTelemetry 已将全部 `gen_ai` 规范从主仓库 `semantic-conventions`（`v1.45.0`）迁出至独立仓库 **`open-telemetry/semantic-conventions-genai`**，当前首个发行版 `v0.1.0`（发布日期 2026-11-21；核验日期 2026-12-06）。来源：https://opentelemetry.io/docs/specs/semconv/gen-ai/ 、https://github.com/open-telemetry/semantic-conventions-genai/releases/tag/v0.1.0 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/README.md
  - 许可证：Apache License 2.0（OpenTelemetry 规范仓标准许可；具体 LICENSE 原文本次未单拉，沿用 CNCF/OpenTelemetry 仓约定，精确文件头**未核实**）。

- **架构要点（事实）**
  - **稳定性状态**：Spans（`gen-ai-spans.md`）、Agent Spans（`gen-ai-agent-spans.md`）与 Metrics（`gen-ai-metrics.md`）**全部处于 `Development` 状态**，属性与结构仍可能发生破坏性变更；仓库 README 中的 `Schema URL` 甚至仍标注 `TODO`。来源：https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/README.md 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-spans.md 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-agent-spans.md 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-metrics.md
  - **覆盖的 Span 与 Metric 体系**：
    - 客户端推理与工具调用 Span：覆盖 `Inference`、`Embeddings`、`Retrievals`、`Memory`、`Execute tool`（工具执行）；Agent 侧覆盖 `Create agent`、`Invoke agent`（client/internal）、`Plan` 与 `Execute tool`。来源：https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-spans.md 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-agent-spans.md
    - 核心低基数指标：`gen_ai.client.operation.duration`（直方图）、`gen_ai.client.token.usage`（按 input/output 拆分，来自搜索摘要与 `gen-ai-metrics.md` 目录；`gen-ai-metrics.md` 另有服务端 TTFT/TPOT 及 Agent 指标）。来源：https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-metrics.md
  - **敏感正文采集默认关闭原则**：规范正文明确规定，模型指令、用户输入和模型输出属于敏感且大体积数据，**OpenTelemetry 埋点默认不应（SHOULD NOT）采集正文**，仅应提供显式 opt-in 选项；并推荐三种模式：① 默认不采正文；② 仅在预生产等场景写入属性（`gen_ai.system_instructions`、`gen_ai.input.messages`、`gen_ai.output.messages`）；③ **生产环境推荐将正文存入独立受控外部存储，Span 上只记录引用 ID**。来源：https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-spans.md

- **值得借鉴（判断）**
  - **与本系统已有边界高度同构**：本系统 `storage.md` 已规定 `model_usage_attempt` 严禁存提示词/临床/模型正文，对话正文由 `pi-durable` 持久表受控持有（见 [storage.md](../architecture/storage.md) 与 [security-and-reliability.md](../architecture/security-and-reliability.md)）。这恰好对应 GenAI 规范推荐的生产模式 ③——**遥测 Span 严禁携带任何临床文本或 prompt/completion，只记录低基数 `gen_ai.*` 属性（模型名、token 数、耗时、结束原因、工具名、错误类型）及指向 `pi-durable` 会话/消息或 `model_usage_attempt.id` 的引用 ID**。
  - 可直接借用其 Span 分层模型建模本系统智能体链路：`invoke_agent`（医生一次智能体交互）→ `inference`（模型推理）→ `execute_tool`（只读查询 / 提案起草 / 11 个窄端口调用）→ 独立审批后触发的 `changeset.saga`（关联同一 `requestId` / `correlationId`）。

- **不应借鉴或不适配（判断）**
  - 由于规范仍处于 `Development`（`v0.1.0`），不应强绑定外部不断变动的 semconv 自动代码生成包作为内部持久化 Schema；应在仓内用一层极薄的常量映射模块封装所需 `gen_ai.*` 字段名（未来升级只需单点替换），避免污染 `model_usage_attempt` 等核心领域表。

---

## 9. Langfuse

- **版本与许可证**
  - 当前发行版：`v4.94.0`（发布日期 2026-12-04；核验日期 2026-12-06）。来源：https://github.com/langfuse/langfuse/releases/tag/v4.94.0
  - 许可证：**双层许可**（版权归属 `ClickHouse, Inc.`）：仓库中位于 `ee/`、`web/src/ee/`、`worker/src/ee/`、`packages/shared/src/server/ee/` 目录下的企业功能受商业 `ee/LICENSE` 约束（须持有效 Langfuse Enterprise License）；其余核心代码采用 **MIT Expat** 许可证。来源：https://raw.githubusercontent.com/langfuse/langfuse/main/LICENSE 、https://raw.githubusercontent.com/langfuse/langfuse/main/ee/LICENSE

- **架构要点（事实）**
  - **自托管重型 7 容器基础设施依赖**：直接核验官方主干 `docker-compose.yml`（v4），自托管 Langfuse 必须同时部署 **7 个服务容器**：
    1. `langfuse-web`（Web UI + API）
    2. `langfuse-worker`（异步事件消费与入库）
    3. `langfuse-ai-gateway`（AI 网关服务）
    4. `clickhouse`（`clickhouse-server:26.3.62.3`，分析型追踪存储）
    5. `postgres`（`postgres:17`，业务配置与用户存储）
    6. `redis`（`redis:7`，消息队列与缓存）
    7. `minio`（对象存储，承载大载荷与媒体）
    来源：https://raw.githubusercontent.com/langfuse/langfuse/main/docker-compose.yml
  - **原生 OTLP 接收能力**：自 `v3.22.0` 起，Langfuse 提供原生 OTLP 接收端点 `/api/public/otel`，允许已采用 OpenTelemetry SDK/Collector 的应用直接推送标准 Trace，无需锁死于专有 SDK。来源：https://langfuse.com/integrations/native/opentelemetry

- **值得借鉴（判断）**
  - 仅借鉴其 **OTLP 解耦理念** 与 LLM Trace 视图设计（将 Agent Session → Trace → Generation/Tool Observation 层级关联展示，并统计延迟、Token 与成本）。
  - 在**研发期 `sandbox` 评测环境或院外多院区汇总平台（若远期存在）**，由于本系统输出标准 OTLP + `gen_ai.*` 属性，未来可零改代码通过 OTLP 端点对接外部 Langfuse 实例，用于离线 Prompt 对比与评测分析。

- **不应借鉴或不适配（判断）**
  - **坚决不作为院内离线单节点 `live` 部署的必选或默认组件**：
    1. **资源与运维倒挂**：本系统业务本体是“单 Node.js 进程 + 单 SQLite 文件”的极简架构，而 Langfuse v4 为承载每秒数百事件的云端分析规模，强制拉起 ClickHouse + PostgreSQL + Redis + MinIO + 3 个应用容器共 7 个常驻服务，内存占用与运维复杂度远超 HIS 业务本体本身。
    2. **数据面与静态加密冗余**：将智能体链路同时落入 ClickHouse + PostgreSQL + MinIO，会制造三套额外持久化面，显著放大单节点备份、磁盘占用与静态加密边界治理负担。

---

## 10. OpenLLMetry（含 `openllmetry-js`）

- **版本与许可证**
  - Python 主仓 `traceloop/openllmetry`：`0.63.1`（核验日期 2026-12-06）；JavaScript/TypeScript 仓 `traceloop/openllmetry-js`（包名 `@traceloop/node-server-sdk`）：`0.27.0`（发布日期 2026-05-29；核验日期 2026-12-06）。来源：https://github.com/traceloop/openllmetry/releases/tag/0.63.1 、https://github.com/traceloop/openllmetry-js/releases/tag/v0.27.0
  - 许可证：Apache License 2.0。来源：https://raw.githubusercontent.com/traceloop/openllmetry-js/main/LICENSE

- **架构要点（事实）**
  - **基于 OTel 的自动埋点套件**：构建在 OpenTelemetry JS SDK 之上，提供针对主流厂商 SDK（OpenAI、Azure OpenAI、Anthropic、Cohere、Bedrock、Vertex AI、Google GenAI）与框架（LangChain、LlamaIndex、MCP client）以及向量库的自动 Instrumentation，支持对接 OpenTelemetry Collector、Grafana Tempo、SigNoz 等任意 OTLP 后端。来源：https://raw.githubusercontent.com/traceloop/openllmetry-js/main/README.md 、https://raw.githubusercontent.com/traceloop/openllmetry-js/main/packages/traceloop-sdk/src/lib/interfaces/initialize-options.interface.ts
  - **正文采集默认开启（关键隐患）**：在 `InitializeOptions` 接口源码中，`traceContent?: boolean` 明确注明 **`Defaults to true`**（即默认把 prompts、completions 和 embeddings 全部写入 Trace！必须显式配置 `traceContent: false` 才能关闭）。来源：https://raw.githubusercontent.com/traceloop/openllmetry-js/main/packages/traceloop-sdk/src/lib/interfaces/initialize-options.interface.ts
  - **依赖版本滞后**：`@traceloop/node-server-sdk@0.27.0` 自 2026-05-29 后未再发版，其 `peerDependencies` 仍停留在 `@opentelemetry/sdk-trace-base: ^2.0.0` 与 `@opentelemetry/resources: ^2.0.0`，尚未适配 2026 年底的 OpenTelemetry JS `v3.x`。来源：https://raw.githubusercontent.com/traceloop/openllmetry-js/main/packages/traceloop-sdk/package.json

- **值得借鉴（判断）**
  - 其核心模式——“直接输出标准 OTLP + `gen_ai.*` 属性，不绑定任何专有 SaaS 后端”——完全正确，应在本系统 `agent-runtime` 中复用。

- **不应借鉴或不适配（判断）**
  - **不建议直接引入 `@traceloop/node-server-sdk` 及其自动猴子补丁**：
    1. **不覆盖本系统核心智能体运行时**：本系统智能体运行在 `@earendil-works/pi-durable` + `@earendil-works/pi-ai` 之上（见 [apps/server/package.json](../../apps/server/package.json)），且存在自定义本地模型/CLI/阿里云百炼语音及待签批变更集 Saga，OpenLLMetry-JS 的 LangChain/OpenAI 猴子补丁既无法完整捕获 `pi-durable` 的 Park 挂起/审批恢复语义，又无法追踪自定义 Provider 包装层。
    2. **默认 `traceContent: true` 与 PHI 脱敏边界相悖**：默认抓正文属于危险默认值（fail-open），容易因配置遗漏将临床病历正文泄入追踪后端。
    3. **OTel v2 vs v3 依赖冲突**：其 `peerDependencies` 停留在 OTel JS v2，会与最新 OTel JS `v3.1.2`（稳定 Logs SDK + 原生 ESM `exports`）冲突。

---

## 对比表

### 表 1：SQLite 生产化（备份 / 复制 / 加密）方案对比

| 方案 | 版本（2026-12-06） | 许可证 | 典型 RPO / RTO | 静态加密能力 | 单节点离线适配度 | 与 `better-sqlite3` / Litestream 兼容性 |
| --- | --- | --- | --- | --- | --- | --- |
| **SQLite 在线备份 API / `VACUUM INTO`** | `3.54.1`（`better-sqlite3 13.2.0`） | Public Domain / MIT | RPO = 备份周期（如 15m–24h）；RTO = 分钟级（拷贝/校验） | 本身无；依赖 OS 卷加密或外部工具 | 极高（零额外进程） | 原生内置；注意多连接写会重启 `.backup()`，`VACUUM INTO` 不重启但需 2x 空间 |
| **Litestream** | `v0.5.19` | Apache-2.0 | RPO ≈ 1–5 秒（默认 1s 异步同步）；RTO = 秒至数分钟（取决于快照周期与库大小） | **不支持**库内加密，且 `v0.5+` 移除 `age` 客户端加密；仅支持 S3 SSE 或 OS 盘加密 | 极高（单二进制，支持 `file://` 异盘、SFTP、本地 MinIO/RustFS） | 与明文 WAL 兼容；**与 SQLCipher / MultipleCiphers 互斥**（内嵌 `modernc.org/sqlite` 无法解密） |
| **LiteFS** | `v0.5.14`（2025-04 停滞） | Apache-2.0 | 面向集群复制，非单机灾备工具 | 无 | 极低（需 FUSE，且 Fly.io 声明不支持） | 不适配单节点架构 |
| **SQLCipher** | `v4.21.0` | BSD-3-Clause（社区版）/ 商业许可 | 同 SQLite 备份机制 | 强（AES-256-CBC + HMAC-SHA512，全库加密） | 中（需自编原生插件与 OpenSSL 链路） | 需定制重编 `better-sqlite3`；**不兼容标准 Litestream** |
| **SQLite3 Multiple Ciphers + `better-sqlite3-multiple-ciphers`** | `v2.7.1` / `v13.2.0` | MIT | 同 SQLite 备份机制 | 强（默认 ChaCha20-Poly1305，兼容 SQLCipher 4、AES-256-GCM） | 高（N-API 预编译包，drop-in 替代，需 `node >= 22`） | 与 `better-sqlite3` API 兼容；**不兼容标准 Litestream**；首次加密及 `VACUUM INTO` 需非 WAL |
| **libSQL / Turso 嵌入式副本** | `libsql-server-v0.24.32` | MIT | 依赖远端主库同步 | 客户端支持 `encryptionKey` | 低（写须转发远端主库，额外常驻 `sqld`） | 异步驱动，与同步短事务架构冲突；官方新项目改推 Turso Sync |

### 表 2：可观测性与 LLM 链路追踪方案对比

| 方案 | 版本（2026-12-06） | 许可证 | 信号成熟度 | 自托管部署依赖 | 正文隐私控制 | 院内离线单节点适配度 |
| --- | --- | --- | --- | --- | --- | --- |
| **OpenTelemetry JS** | `v3.1.2`（API `1.10.0`） | Apache-2.0 | Traces/Metrics/Logs 仓内 README 均为 Stable（官网文档仍滞后标 Logs 为 Development） | 零硬依赖（应用内 SDK，可导出 OTLP） | 完全由手工埋点控制，可零正文 | **极高**（核心埋点基座） |
| **OTel GenAI 语义约定** | `v0.1.0`（独立仓） | Apache-2.0（约定） | **Development**（可能破坏性变更） | 仅规范定义，零运行依赖 | 明确要求默认不采正文（SHOULD NOT），生产推荐外部引用 ID | **高**（薄封装借用命名，不强绑版本） |
| **OpenLLMetry-JS** | `v0.27.0`（2026-05） | Apache-2.0 | 社区演进中（滞后于 OTel JS v3） | 应用内插件，导出 OTLP | 默认 **`traceContent: true`**（需显式关闭） | **低**（不覆盖 `pi-durable` / 自定义语音与 Saga，且 OTel v2 冲突） |
| **Langfuse** | `v4.94.0` | MIT Expat + `ee/` 商业许可 | 生产成熟（支持 OTLP `/api/public/otel`） | **极重**：7 容器（Web + Worker + AI Gateway + ClickHouse + PostgreSQL + Redis + MinIO） | 支持服务端脱敏与配置，但引入多套持久化面 | **极低**（不适合院内单节点 live；仅可作院外/研发期可选 OTLP 后端） |
| **辅助对照：Jaeger v2 + Pino** | Jaeger `v2.23.0` / Pino `v10.4.0`（另 OTel Collector `v0.166.0`） | Apache-2.0 / MIT | 生产成熟 | **极轻**：Jaeger v2 为单二进制（内置 OTel Collector 引擎 + OTLP 4317/4318 + Badger 本地盘存储 + Web UI 16686）；Pino 为进程内 JSON 日志 | 仅接收应用显式发出的脱敏 Span/Log | **极高**（院内单节点最小可行离线后端） |

---

## 对目标架构的建议

### 关键问题逐一回答

#### 问题 1：单节点 `live` 部署的备份、恢复、RPO/RTO 与 PHI 静态加密可选项及代价

本次一手源码核验揭示了一个决定整体设计走向的**核心互斥约束**：**标准 Litestream（内嵌无加密 `modernc.org/sqlite`）无法打开 SQLCipher 或 SQLite3 Multiple Ciphers 加密后的 SQLite 文件，且 `v0.5+` 已移除 `age` 客户端加密**。因此，`live` 单节点存在两条清晰的工程路线：

- **路线 A（推荐首选）：OS 卷级静态加密（LUKS / dm-crypt） + Litestream 持续复制（异盘/院内 SFTP/本地对象存储） + 定期全量校验备份**
  - **静态加密实现**：操作系统层对 `.data/` 所在数据分区与异盘/备份卷启用 Linux LUKS2（`dm-crypt`，AES-XTS-256），密钥由院内服务器 TPM2 或启动期受管密钥注入。数据库文件在磁盘落盘即密文，进程内 `better-sqlite3` 与 `Litestream` 零感知、零性能折损（利用 CPU AES-NI，且无 SQLite 页级重新加密复杂度）。
  - **备份与 RPO / RTO**：
    - Litestream 以 `systemd` 伴随服务运行，将 `Operational SQLite`（及 `Data Catalog SQLite`）增量复制到**本机第二块独立物理盘（`file://`）或院内独立备份机（`sftp://` / 院内 MinIO）**；将 `snapshot.interval` 调短至 `1h`–`4h`，默认 `sync-interval: 1s`。
    - **RPO**：约 **1–5 秒**（突发断电/毁盘最多丢失尚未同步的最近 1 秒左右提交；本地主库 `PRAGMA synchronous = FULL` 保证非毁盘重启零丢失）。
    - **RTO**：**2–10 分钟**（假设专科试点库体积 1–10 GB：停止应用 → `litestream restore -o candidate.sqlite` → 经既有 `db:restore` 执行 `integrity_check`、`foreign_key_check` 并与尚存权威库合并 `registration_number_authority` 按日门诊号高水位 → 切换启动）。
  - **代价与前提**：前提是医院机房/运维允许配置 OS 卷级加密（且若复制到院内 SFTP/NAS，目标端存储也须加密或经传输+目标端加密）；进程内若发生宿主机 root 权限泄露，运行态挂载点可见明文文件（这与把 SQLCipher 密钥放在同机环境变量中的威胁边界基本等价）。

- **路线 B（备选：当医院只给裸目录、无法控制宿主磁盘加密或要求单文件拷贝即密文时）：`better-sqlite3-multiple-ciphers` 应用层加密 + 进程内受控定时快照**
  - **静态加密实现**：将 `better-sqlite3` 替换为 `better-sqlite3-multiple-ciphers`（`v13.2.0`），仅在 `live` 模式启用加密（推荐默认 `sqleet` ChaCha20-Poly1305 或兼容 `cipher='sqlcipher'; legacy=4`），注入 256-bit 随机 raw key（禁用弱口令，避开 PBKDF2 冷启动耗时）。
  - **备份与 RPO / RTO**：放弃 Litestream，改为服务端内建调度器按固定周期（如每 15 分钟）触发热备份并同步至异盘/SFTP：
    - 若使用单连接 `db.backup()`，必须保证无第二个写连接并发写入（见问题 2 的 `pi-durable` 拆库建议），否则备份会被反复重启；
    - 若使用 `VACUUM INTO`，需留意 SQLite3 Multiple Ciphers 对 `VACUUM INTO` 修改参数时的非 WAL 约束，须在落地前对同密钥 `VACUUM INTO` 的 WAL 行为做实测验证（**未核实**）。
    - **RPO**：等于备份周期（**15 分钟–1 小时**），显著劣于路线 A 的秒级 RPO。
    - **RTO**：**5–15 分钟**（拉回最近密文全量备份 → 注入密钥校验 → 走 `db:restore` 高水位合并）。
  - **代价**：牺牲秒级 RPO、引入约 5%–15% CPU 加密开销（据 SQLCipher 官方基准）、承担第三方个人维护原生插件的供应链风险，且不能无缝接入 Litestream 生态。

> **通用恢复红线（两条路线均必须保留）**：无论从 Litestream PITR 还是全量密文备份恢复，**严禁直接裸覆盖 `.data/clinmesh.sqlite` 后启动**；必须复用现有 `db:restore` 的受控恢复流程（停止旧服务 → 合并最新 `registration_number_authority` 门诊号高水位 → 校验完整性与外键 → 清理残留 `-wal`/`-shm` 及 Litestream 本地 `.meta` 目录后重启），并同步核对 `Outbox` 中未决外部写入（L3 `external-clinical-write` 与 `charge-capture` 等）以防重复回写医院 HIS。

---

#### 问题 2：科室试点规模下 SQLite 单写者容量风险量化与缓解手段

**场景建模与定量估算（判断，基于典型专科门诊/病区负载与 SQLite 单写者排队特性）**：
假设一个科室试点有 **30–50 名活跃医护**（峰值同时在岗 20–30 人）加经反代接入的患者端轻量请求：
- **写事务到达率（$\lambda$）估算**：
  1. 人类临床操作与 L1–L3 窄端口同步写入（`patient-encounter-feed`、`service-request-feed`、`diagnostic-report-feed`、`critical-alert-status`、`charge-capture` 等）：约 `1–4 writes/s`（突发报告回传或早高峰集中开单可达 `8–15 writes/s`）。
  2. `pi-durable` 会话持久写（每次流式对话轮次、工具调用状态、Park 挂起/恢复）与 `model_usage_attempt` 预占/结算写：约 `1–3 writes/s`。
  3. 后台 `OutboxDispatcher` 租约领取/状态推进 + 后台到期扫描（如预览过期、会话/保留期清理）+ 提案预演短时写锁：低频但呈**突发毛刺型**。
  - 综合常态写到达率约 **`3–8 writes/s`**，短时突发 **`15–25 writes/s`**。
- **单写者排队风险量化（M/G/1 排队模型视角）**：
  - 在本地 NVMe + WAL + `synchronous=FULL` 下，一个良好索引的短业务 Command 写事务典型持锁耗时 $S \approx 2\text{–}15\text{ ms}$（`fsync` 占大头，约 0.5–3 ms，复杂 Command 含 FHIR JSON + Search 索引 + `audit_head` 更新约 5–15 ms）。
  - **安全区**：若 $S_{\text{avg}} = 10\text{ ms}$ 且 $\lambda = 10\text{ writes/s}$，写锁利用率 $\rho = \lambda \cdot S = 0.10$（10%），排队等待几乎为零（< 2 ms），`busy_timeout = 5000 ms` 绰绰有余。
  - **雪崩风险点（真正会把科室试点打挂的不是平均 QPS，而是尾延迟毛刺与锁升级！）**：
    1. **写锁长尾毛刺（最危险）**：若“提案预演”或“后台到期扫描”在事务内持写锁达到 `300–800 ms`（例如一次扫描更新数千行、或提案预演在写事务内重放复杂校验/多表试写回滚），在 $\lambda = 20\text{ writes/s}$ 的早高峰下，单次 500 ms 写锁就会堆积 10 个写请求，连带叠加 `audit_head` 条件更新重试与 WAL Checkpoint 争抢，极易将 P99 推破 5 秒触发 `SQLITE_BUSY`。
    2. **多连接 `BEGIN DEFERRED` 隐式锁升级**：现有系统存在主连接 + `pi-durable` 独立 WAL 连接（+ 未来若启用 Litestream 的 checkpoint 连接）。只要任何代码路径误用 `BEGIN DEFERRED` 先 `SELECT` 后 `UPDATE`，SQLite 会**无视 `busy_timeout = 5000` 立即抛出 `SQLITE_BUSY`**！
    3. **Checkpoint 饥饿与 WAL 膨胀**：若有只读大报表查询、慢速导出或未及时关闭的游标长时间持有读快照，会阻止 checkpoint 推进，导致 `-wal` 膨胀至数百 MB 甚至 GB 级，拖慢所有读写并放大单次 `RESTART`/`TRUNCATE` checkpoint 暂停时间。
    4. **单行热点冲突**：`audit_head(workspace_id, epoch, audit_domain, ...)` 与 `registration_number_counter` 都是单行强顺序热点；在单进程内若全部走 `BEGIN IMMEDIATE` 则自然串行不会冲突，但若通过独立连接（或应用层乐观锁重试不当）交错读写，会造成无效回滚放大写锁占用。

**六项具体工程缓解手段（判断）**：
1. **提案预演移出主库写锁**：提案预演（dry-run / 校验待签批变更集）**绝不应在 `Operational SQLite` 上持有写锁再 `ROLLBACK`**（大事务 `ROLLBACK` 同样阻塞所有并发写者）。应改为：① 纯只读查询 + 内存领域纯函数（`packages/core`）推演状态迁移；② 若必须借助真实 SQL 验证，仅对单个患者/就诊子集在内存临时 `:memory:` SQLite 或只读事务中预演，签批后再由服务端 Saga 按序以多个 `< 50 ms` 的短 `BEGIN IMMEDIATE` 事务提交。
2. **后台到期扫描强制分批（Chunked）+ 写锁让步**：所有后台清理（`model_usage_retention`、过期预览、Outbox 租约回收）按固定小批量（如 `LIMIT 50–100` 行/事务，单批目标 `< 20 ms`）循环提交，批次间 `setImmediate` / 50–100 ms 休眠让出写锁，且严禁在早高峰临床窗口执行全表扫描式清理。
3. **将 `pi-durable` 会话库与 `Operational SQLite` 物理分库（高杠杆减压）**：当前 `pi-durable` 已使用独立 `better-sqlite3` 连接管理 `pi_*` 表（见 [storage.md](../architecture/storage.md)）。在 `live` 模式下将其物理迁至独立的 `.data/clinmesh-agent.sqlite`，可立即获得三大收益：① 智能体高频流式落盘与临床写事务**零写锁竞争**；② 消除双连接写导致 `better-sqlite3` `.backup()` 被反复重启的隐患；③ 智能体对话正文与核心 HIS 事务事实天然隔离，便于分别设定保留期与备份策略（仅需在 `pi` 触发正式临床 Command 时通过 `requestId` / `auditId` 逻辑关联）。
4. **全链路写事务门禁与硬预算**：强制所有写事务走 `BEGIN IMMEDIATE`（可在 `SqliteUnitOfWork` 封装层与单元测试中禁止裸 `BEGIN`）；在 `live` 节点为单次 `BEGIN IMMEDIATE` 持锁耗时设置监控告警（如 `> 100 ms` 记慢事务告警，`> 500 ms` 视为 P1 缺陷），并继续坚持“外部网络（11 个窄端口 / LLM / 语音）与人工审批一律在事务外”的铁律。
5. **WAL Checkpoint 治理**：显式设置 `PRAGMA journal_size_limit = 67108864`（64 MiB）；为所有只读查询限制结果集上限与执行时间，禁止任何跨请求/跨异步 `await` 的长读事务；若未启用 Litestream，则定期在低峰期以 `PRAGMA wal_checkpoint(PASSIVE)` 兜底并采集 WAL 文件字节数指标。
6. **区分单次签批 Saga 的原子粒度**：医生签批包含多项动作（如同时开立诊断、检验、处方）的变更集时，Saga 按序调用既有单 Command，每个 Command 独立短事务提交并写幂等回执（按幂等键可中断恢复），绝不把整个多步 Saga 包进单一长 SQLite 写事务。

---

#### 问题 3：院内离线单节点环境的最小可行可观测性组合（含智能体与模型调用追踪）

院内离线单节点的核心约束是：**零公网依赖、低内存/CPU 开销、极简运维（不能引入比业务本体还重的集群栈）、且绝不将 PHI/临床正文泄入通用遥测管道**。建议采用**两档渐进式组合**：

- **档位 0（必选，零外部常驻进程基线 — 随 Node.js 业务进程直接交付）**：
  1. **埋点标准层**：接入 `@opentelemetry/api`（`1.10.0`）+ `@opentelemetry/sdk-node` / `@opentelemetry/sdk-trace` + `@opentelemetry/sdk-metrics`（`v3.1.2`），面向以下 5 个关键边界手工埋点：
     - HTTP/Hono 入口（绑定 `X-Correlation-Id` 与 OTel `trace_id`）；
     - `CommandExecutor` + `SqliteUnitOfWork`（采集 `sqlite.tx.duration` 直方图、`sqlite.busy.count` 计数器、`sqlite.wal.bytes` 仪表盘、`outbox.backlog.count` 仪表盘）；
     - 11 个医院外部窄端口适配器（区分 L0.5/L1/L2/L3 端口名、目标状态、耗时、错误分类）；
     - `agent-runtime`（`pi-durable` 会话轮次、模型推理、工具调用、Park 挂起等待审批时长）——属性命名薄封装对齐 `semantic-conventions-genai`（如 `gen_ai.operation.name`、`gen_ai.request.model`、`gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`、`error.type`），**硬编码禁止采集任何 prompt/completion/临床正文**，只挂 `session_id` / `model_usage_attempt_id` 引用；
     - 医生签批后的 **变更集 Saga 执行器**（每个子 Command Span 通过 `requestId` / `auditId` 串接至原提案 Span）。
  2. **结构化本地日志**：采用轻量高性能 JSON 日志库（如 **Pino `v10.4.0`**，MIT，来源：https://github.com/pinojs/pino/releases/tag/v10.4.0 ）输出至本机滚动日志文件（`logrotate` / `systemd journald`），强制注入 `trace_id`、`span_id`、`correlationId`、`requestId` 及白名单低基数字段，严禁记录患者身份、病历正文与凭证。
  3. **内建运维指标端点**：在仅限内网管理员/回环访问的端点（如 `/api/ops/metrics` 或 `/metrics`）暴露 Prometheus 文本格式指标（或直查 SQLite 关键健康量：WAL 大小、忙锁计数、Outbox 积压、11 端口失败率、模型调用延迟/Token 汇总），衔接现有 `model_usage_attempt` 与 `/api/health`。

- **档位 1（推荐，单二进制/单容器离线可视化增强 — 用于科室试点排障与智能体链路回溯）**：
  - 在同一台院内节点（仅监听 `127.0.0.1` 或院内运维网段）旁路部署 **Jaeger v2（`v2.23.0`，Apache-2.0）单二进制**，配置其内置的 **Badger 本地磁盘存储**（`ephemeral: false`，设 7–14 天 TTL 控制磁盘上限）与原生 OTLP 接收端口（`4317/4318`）和 Web UI（`16686`）。
  - 理由：Jaeger v2 底层已基于 OpenTelemetry Collector 框架重写，单进程即可吃下全部 HTTP + 11 端口 + SQLite + `pi-durable` GenAI + 签批 Saga 的完整火焰图与依赖拓扑，**无需 PostgreSQL、ClickHouse、Redis、MinIO 或 Elasticsearch**，高度匹配院内离线单节点资源边界。
  - 若院内已有 Prometheus/Grafana，则加配单二进制 **OpenTelemetry Collector（`v0.166.0`，Apache-2.0）** 做本地 OTLP 汇集、脱敏过滤（redaction processor）与按需转发；若院内暂无监控设施，Jaeger v2（Badger）+ Pino 本地滚动日志 + 内建 `/metrics` 即构成完整闭环。

---

### 逐项采纳判定清单

| 研究对象 | 判定 | 理由 |
| --- | --- | --- |
| **SQLite WAL + `BEGIN IMMEDIATE` + `busy_timeout` + `journal_size_limit`** | **直接采用** | 现有单写者基线已验证；补齐 `synchronous=FULL`、`journal_size_limit` 与全路径 `BEGIN IMMEDIATE` 硬约束即可稳健支撑科室试点。 |
| **SQLite `VACUUM INTO` / Online Backup API** | **直接采用（按场景分工）** | `VACUUM INTO` 用于低频全量紧凑归档与清痕；`.backup()` 仅在单写连接前提下用于进程内热备。 |
| **Litestream `v0.5.19`** | **直接采用（条件：采用 OS 卷级加密路线 A）** | 单二进制、Apache-2.0、支持院内离线 `file://`/SFTP/MinIO、1 秒级 RPO 且与现有 `db:restore` 高水位合并天然衔接；若改走库内加密路线 B 则不可用。 |
| **LiteFS `v0.5.14`** | **不采用** | 多节点集群 FUSE 方案与单节点架构冲突，且版本长期停滞（2025-04 后无更新）、Fly.io 官方明确不在支持范围。 |
| **SQLCipher `v4.21.0`（源码自编集成）** | **不采用** | 与 `better-sqlite3` 集成维护原生构建链成本过高；仅在需兼容格式时经 `better-sqlite3-multiple-ciphers` 复用其 4.x 格式规范。 |
| **SQLite3 Multiple Ciphers + `better-sqlite3-multiple-ciphers`** | **条件采用（仅当走应用层加密路线 B）** | MIT、N-API 预编译、与 `better-sqlite3` / Drizzle 几乎无缝兼容；但会牺牲 Litestream 秒级 RPO 并引入个人维护包依赖，仅在无法使用 OS 级加密时启用。 |
| **libSQL / Turso 嵌入式副本** | **不采用** | 面向远端主库读扩展、写须经网络转发、异步驱动破坏本地同步短事务模型，且官方新项目已转向 Turso Sync。 |
| **OpenTelemetry JavaScript `v3.1.2`** | **直接采用** | Apache-2.0、Traces/Metrics/Logs 均已在 v3.1.2 稳定、API 与 SDK 解耦，手工埋点零侵入适配 Hono + SQLite + 11 窄端口 + `pi-durable`。 |
| **OpenTelemetry GenAI 语义约定 `v0.1.0`** | **借鉴思想后自研（薄常量映射层）** | 规范已迁独立仓但仍处 `Development`；直接复用其 Span 层级、低基数指标与“默认不采正文、仅留引用 ID”的架构原则，在仓内用薄映射层隔离字段演进风险。 |
| **Langfuse `v4.94.0`** | **不采用（于院内单节点 live）** | v4 自托管强制依赖 7 个容器（ClickHouse + PostgreSQL + Redis + MinIO 等），运维与资源远超业务本体；仅在远期院外/研发评测环境可通过标准 OTLP 可选对接。 |
| **OpenLLMetry / `openllmetry-js` `v0.27.0`** | **不采用** | 不覆盖 `pi-durable` / 审批 Saga / 自定义语音，默认 `traceContent: true` 存在敏感正文泄露隐患，且 `peerDependencies` 停留在 OTel JS v2 与 v3 冲突。 |
| **Jaeger v2（Badger 单二进制）+ Pino** | **直接采用（作为离线最小可观测后端）** | 单二进制原生 OTLP + 本地磁盘持久化，零重型外部存储依赖，与 OTel JS v3 手工埋点形成最小可行离线闭环。 |

---

### 被研究系统需要做出的架构决策点（Decision Points）

1. **决策点 1（静态加密与 RPO 的核心二选一）**：在院内 `live` 单节点部署中，是否将 **OS 卷级加密（LUKS/dm-crypt）设为宿主交付前置条件**以换取 **Litestream 1 秒级 RPO**（路线 A）；还是必须支持“宿主无盘加密”的交付前提，从而改用 **`better-sqlite3-multiple-ciphers` + 15 分钟级进程内全量密文备份**（路线 B）？
2. **决策点 2（`pi-durable` 物理分库边界）**：`live` 模式下是否将 `pi_*` 会话/记忆表从 `Operational SQLite` 拆出至独立的 `.data/clinmesh-agent.sqlite`？拆库可显著降低临床主库写锁竞争并解除多连接对 `.backup()` 的重启干扰，代价是跨库关联仅靠逻辑 ID（`requestId`/`auditId`）而非 SQLite 外键，且备份/Litestream 需同时纳管两个库文件。
3. **决策点 3（提案预演的执行隔离策略）**：明确禁止提案预演在 `Operational SQLite` 上持写锁后回滚；决策采用“纯内存领域函数只读推演”还是“单患者子集投影至临时 `:memory:` SQLite 推演”。
4. **决策点 4（SQLite 刷盘级别）**：`live` 模式下是否将 `PRAGMA synchronous` 锁定为 `FULL`（保证单机断电零已提交事务丢失），而仅在 `sandbox` 仿真模式下允许 `NORMAL` 提速？
5. **决策点 5（Node.js 运行时下限同步）**：`better-sqlite3-multiple-ciphers@13.2.0` 要求 `node >= 22`，OpenTelemetry JS `v3.x` 要求 `node >= 22.15.0`，需明确将目标 `live` 节点运行时基线固定在 Node.js 22.15+ LTS（或更新 LTS）。
6. **决策点 6（院内可观测性默认交付形态）**：确认 `live` 单节点默认仅内置“档位 0（OTel API/SDK + Pino 结构化滚动日志 + 内网 `/metrics`）”，还是将“档位 1（旁路 Jaeger v2 Badger 单二进制，仅监听回环端口）”一并纳入标准安装包？

---

## 来源清单

### SQLite 生态一手来源
1. SQLite Current Release (`3.54.1`, 2026-10-16): https://www.sqlite.org/releaselog/current.html
2. SQLite Copyright (Public Domain): https://www.sqlite.org/copyright.html
3. SQLite Write-Ahead Logging (WAL): https://www.sqlite.org/wal.html
4. SQLite Transactions (`DEFERRED` / `IMMEDIATE` / `EXCLUSIVE`): https://www.sqlite.org/lang_transaction.html
5. SQLite `sqlite3_busy_timeout`: https://www.sqlite.org/c3ref/busy_timeout.html
6. SQLite Online Backup API: https://www.sqlite.org/backup.html
7. SQLite `VACUUM` & `VACUUM INTO`: https://www.sqlite.org/lang_vacuum.html
8. `better-sqlite3` Release `v13.2.0`, API Docs & License: https://github.com/WiseLibs/better-sqlite3/releases/tag/v13.2.0 、https://raw.githubusercontent.com/WiseLibs/better-sqlite3/master/docs/api.md 、https://raw.githubusercontent.com/WiseLibs/better-sqlite3/master/LICENSE
9. Litestream Repository, Release `v0.5.19` & Source `db.go`: https://github.com/benbjohnson/litestream/releases/tag/v0.5.19 、https://raw.githubusercontent.com/benbjohnson/litestream/main/README.md 、https://raw.githubusercontent.com/benbjohnson/litestream/main/db.go
10. Litestream Official Docs (How it works / Config / Restore / Tips / File Replica / Migration): https://litestream.io/how-it-works/ 、https://litestream.io/reference/config/ 、https://litestream.io/reference/restore/ 、https://litestream.io/tips/ 、https://litestream.io/guides/file/ 、https://litestream.io/docs/migration/
11. LiteFS Repository, Release `v0.5.14`, License & Fly.io Official Docs: https://github.com/superfly/litefs/releases/tag/v0.5.14 、https://raw.githubusercontent.com/superfly/litefs/main/README.md 、https://raw.githubusercontent.com/superfly/litefs/main/LICENSE 、https://fly.io/docs/litefs/
12. SQLCipher Repository, Release `v4.21.0`, Changelog, License & Official Site: https://github.com/sqlcipher/sqlcipher/releases/tag/v4.21.0 、https://raw.githubusercontent.com/sqlcipher/sqlcipher/master/README.md 、https://raw.githubusercontent.com/sqlcipher/sqlcipher/master/CHANGELOG.md 、https://raw.githubusercontent.com/sqlcipher/sqlcipher/master/LICENSE.md 、https://www.zetetic.net/sqlcipher/
13. SQLite3 Multiple Ciphers Release `v2.7.1`, License & Official Docs: https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.7.1 、https://raw.githubusercontent.com/utelle/SQLite3MultipleCiphers/main/LICENSE 、https://utelle.github.io/SQLite3MultipleCiphers/ 、https://utelle.github.io/SQLite3MultipleCiphers/docs/ciphers/cipher_overview/ 、https://utelle.github.io/SQLite3MultipleCiphers/docs/faq/faq_overview/
14. `better-sqlite3-multiple-ciphers` Release `v13.2.0`, README, `package.json` & License: https://github.com/m4heshd/better-sqlite3-multiple-ciphers/releases/tag/v13.2.0 、https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/README.md 、https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/package.json 、https://raw.githubusercontent.com/m4heshd/better-sqlite3-multiple-ciphers/master/LICENSE
15. libSQL Repository, Release `libsql-server-v0.24.32`, License & Turso Embedded Replicas Docs: https://github.com/tursodatabase/libsql/releases/tag/libsql-server-v0.24.32 、https://raw.githubusercontent.com/tursodatabase/libsql/main/README.md 、https://raw.githubusercontent.com/tursodatabase/libsql/main/LICENSE.md 、https://docs.turso.tech/features/embedded-replicas/introduction

### 可观测性与 LLM 追踪一手来源
16. OpenTelemetry JavaScript Official Docs, Release `v3.1.2`, `v3.0.0`, README & `sdk-logs` / `api` Packages: https://opentelemetry.io/docs/languages/js/ 、https://github.com/open-telemetry/opentelemetry-js/releases/tag/v3.1.2 、https://github.com/open-telemetry/opentelemetry-js/releases/tag/v3.0.0 、https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/README.md 、https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/packages/sdk-logs/package.json 、https://raw.githubusercontent.com/open-telemetry/opentelemetry-js/main/api/package.json
17. OpenTelemetry GenAI Semantic Conventions Migration Notice & Dedicated Repo (`v0.1.0`): https://opentelemetry.io/docs/specs/semconv/gen-ai/ 、https://github.com/open-telemetry/semantic-conventions-genai/releases/tag/v0.1.0 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/README.md 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-spans.md 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-agent-spans.md 、https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-metrics.md
18. Langfuse Release `v4.94.0`, Licenses, `docker-compose.yml` & OpenTelemetry Endpoint Docs: https://github.com/langfuse/langfuse/releases/tag/v4.94.0 、https://raw.githubusercontent.com/langfuse/langfuse/main/LICENSE 、https://raw.githubusercontent.com/langfuse/langfuse/main/ee/LICENSE 、https://raw.githubusercontent.com/langfuse/langfuse/main/docker-compose.yml 、https://langfuse.com/integrations/native/opentelemetry
19. OpenLLMetry & OpenLLMetry-JS Releases (`0.63.1` / `0.27.0`), License, README, `package.json` & SDK Options: https://github.com/traceloop/openllmetry/releases/tag/0.63.1 、https://github.com/traceloop/openllmetry-js/releases/tag/v0.27.0 、https://raw.githubusercontent.com/traceloop/openllmetry-js/main/LICENSE 、https://raw.githubusercontent.com/traceloop/openllmetry-js/main/README.md 、https://raw.githubusercontent.com/traceloop/openllmetry-js/main/packages/traceloop-sdk/package.json 、https://raw.githubusercontent.com/traceloop/openllmetry-js/main/packages/traceloop-sdk/src/lib/interfaces/initialize-options.interface.ts
20. 离线单节点辅助后端对照来源（Jaeger v2 `v2.23.0`、OpenTelemetry Collector `v0.166.0`、Pino `v10.4.0`）：https://github.com/jaegertracing/jaeger/releases/tag/v2.23.0 、https://raw.githubusercontent.com/jaegertracing/jaeger/main/README.md 、https://raw.githubusercontent.com/jaegertracing/jaeger/main/LICENSE 、https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/v0.166.0 、https://github.com/pinojs/pino/releases/tag/v10.4.0

### 仓内已读背景文档（只读引用）
- [system.md](../architecture/system.md)
- [storage.md](../architecture/storage.md)
- [security-and-reliability.md](../architecture/security-and-reliability.md)
- [architecture-reference-decisions.md](architecture-reference-decisions.md)
- [2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md](2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md)
- [apps/server/package.json](../../apps/server/package.json)
