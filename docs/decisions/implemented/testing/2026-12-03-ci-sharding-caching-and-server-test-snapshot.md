# Agent Note: CI 五组扩容分片、持久化缓存与服务端测试模板快照隔离

Status: implemented

## Problem

原[选择性并行 CI 与分片复用决策](2026-10-25-selective-parallel-ci.md)的四组拓扑（`unit` 2 分片、`e2e` 不分片）已成瓶颈：

1. **服务端冷启动与单文件拖尾**：每次 `createClinMeshRuntime()` 重复执行 125+ SQL 迁移（附带冗余 `PRAGMA integrity_check`）、重算 `computeOperationCatalogHash()` 与 10 次串行 `scrypt`；巨型 `outpatient-workflow-http.test.ts` 与 `role-workspaces.test.tsx` 锁死文件分片下限。
2. **E2E 单机串行与无缓存重建**：`e2e` 未分片；缺少 PR 并发取消；`.turbo/cache` 与 `~/.cache/ms-playwright` 未持久化；`turbo.json` 中 `test.dependsOn: ["^test"]` 引发无谓串行。
3. **新包未入路由与指纹过粗**：`packages/data-foundation` 与 `packages/agent-mirage` 未纳入 `scripts/ci/ci.ts`，且纯后端源码修改使不加载后端代码的 `browser` 缓存失效。

## Decision

在保留原保守差异核验、主线 `push` 全量门禁、`verify` 失败关闭门禁、Tailwind 候选扫描与 `@surgery-flow` 无分片隔离的前提下，部分取代原四组分片布局：

1. **五组扩容分片与并发控制**：`.github/workflows/ci.yml` 增加 PR 并发取消（主线 `push` 不取消）；`unit` 解耦为 `unit-server`（`@clinmesh/server` `1/4`..`4/4`）与 `unit`（全量与前端计划使用四片，每片串行运行各包和脚本）；`e2e` 在独立 runner 上运行 12 个常规分片和 1 个 `@dedicated-e2e` 独占分片（含 `@surgery-flow` 与 `@pci-flow`）；`turbo.json` 声明 `globalDependencies`、移除 `test` 的 `^test` 依赖并关闭 `test` 与 `@clinmesh/docs#build` 缓存。
2. **持久化缓存与 `v2` 路由／指纹**：`.github/actions/ci-setup/action.yml` 仅在 `pull_request` 的 `checks` 读写 `.turbo/cache`（主线 `push` 永不读写）；`.github/actions/playwright-cache/action.yml` 由 CI 检查组和文档工作流共用，按冻结锁文件安装的 `@playwright/test` 版本、OS 与架构缓存 `~/.cache/ms-playwright`，命中且存在 Chromium 目录时仅跑 `playwright install-deps chromium`；浏览器及系统依赖安装失败最多尝试三次，间隔 10 秒，最终失败继续阻断作业，测试命令不重试。`scripts/ci/ci.ts` 补齐两后端包到 `testPackages`，`tests` 模式将 `apps/server/` 测试路由到 `unit-server`，新增保守 `backend-packages` 分流，并升级 `v2` 指纹（`browser` 排除纯后端源码 blob 哈希但保留 Tailwind 扫描，`unit-server` 与 `unit` 独立测试互不失效）。
3. **服务端冷启动与模板快照**：缓存不可变 `computeOperationCatalogHash()`、`applyMigrations()` 直接读迁移版本并缓存默认 `drizzle/`、`seedSyntheticAccounts()` 并发注册缺失账号（保持独立盐与 `scrypt`）。`openClinMeshDatabase` 与 `createClinMeshRuntime` 接受默认关闭的显式测试选项（生产与认证／CSRF／Origin／迁移测试保持标准 `scrypt` 与默认持久性）；非认证测试与 `browser-server.ts` 经 `apps/server/tests/fixtures/test-runtime.ts` 使用 worker 级只读模板快照（业务库与文件化 `clinmesh-catalog.sqlite`），每用例 `copyFileSync` 物理隔离并支持向后兼容验证既有 `scrypt` 密码。拆出 6 份门诊工作流测试（同步本体 YAML 绑定）与 3 份前端工作台测试，用例数零缩减。
4. **服务端按耗时分片**：Vitest 默认的路径散列等量切片会让多个长测试长期集中在同一片。保留四个 runner，在 [ServerSequencer](../../../../apps/server/vitest.config.ts) 中只覆盖分片步骤，沿用 Vitest 的文件发现、片内排序和定向执行。将[历史长文件耗时](../../../../scripts/ci/server-shards.ts)随代码版本化，避免各 runner 在线拉取不同样本造成重漏。每个文件都计入导入和进程开销，防止大量短文件挤到一片。权重会随测试演进而过时，出现持续偏斜时用完整一轮日志刷新，并以另一轮逐文件耗时回放验证。

Turbo 的并发上限只约束包数，各包的 Vitest 仍会按可见 CPU 数启动多个 worker。全量与前端计划同时指定 `--concurrency=1` 和 `--maxWorkers=1`，将 jsdom 并行移到独立 runner，代价是增加两台 runner 的启动开销。Vitest 默认拒绝分片数多于测试文件数的包，因此文件不足四个的严格套件集中在末片完整执行，保留缺失测试时的失败检查。

每个 Playwright worker 都会启动真实服务端，同机运行两个 worker 会争用 CPU，使较慢 runner 上的时序断言偶发失败。仅在 `e2e` 作业设置 `PLAYWRIGHT_WORKERS: 1`，保留 `browser` 和本地默认并发。常规集合从 6 台双 worker 改为 12 台单 worker，维持 12 个并行执行槽位。代价是更多 runner 的初始化开销，实际耗时还取决于排队时间和独占分片的串行耗时。

## Alternatives considered

- **浏览器 runner 漂移与缺源恢复**：CI `browser`／`e2e` 及 Documentation `build` 固定 `ubuntu-24.04`；锁定 Playwright 1.63.0 已正式支持 26.04，且两版 Chromium 与字体依赖包名一致，固定版本只为隔离 runner 镜像漂移。源自检与按当前发行版补齐签名 deb822 归档解决部分 runner 仅剩 Microsoft 源、Mirrorlist 缺失导致的确定性缺包；完整配置且本地 Mirrorlist 可用时保持不变，失效 Mirrorlist 的 Ubuntu 条目备份后停用，缺包重试前刷新索引。仅补写替代源仍会让 APT 读取失效条目，因此不采用；先备份再只停用受影响条目，保留其他源与故障原文。普通 `apt-get update` 的致命错误仍阻断安装，但不使用 `--error-on=any`：该参数连 Microsoft 等第三方源的瞬时错误也会升级为整体失败，而只刷新官方源需要额外维护源过滤配置；直接采用 APT 默认错误策略，并以 Playwright 依赖安装的真实结果把关，代价是允许瞬时失败时复用已有索引。仅增加重试无法修复配置缺失，全部作业固定版本又扩大了与浏览器依赖无关的变更面。安装合同归[测试策略](../../../TESTING.md#github-ci-的检查选择与并行)。

- **共享可变 `:memory:` SQLite + 事务回滚**：无法覆盖 WAL 竞争、多连接重启与独立临时文件生命周期，易致状态污染。
- **通过 `NODE_ENV=test` 隐式关闭 `scrypt`／`synchronous`**：认证安全测试会与生产默认行为脱钩，显式参数注入更安全。
- **用 `turbo --affected` 替代 `scripts/ci/ci.ts`**：无法覆盖根级 Tailwind 扫描与无 `node_modules` 的 `plan`/`verify` 门禁。

## Consequences

- 完整 PR CI 墙钟时间与本地服务端单测均显著缩短，覆盖率与生产安全基线零妥协。
- 变更 CI 分片或新增后端孤立包时须同步维护 `scripts/ci/ci.ts` 及对应 `ci*.spec.ts`。
