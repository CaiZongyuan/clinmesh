# Agent Note: CI 五组扩容分片、持久化缓存与服务端测试模板快照隔离

Status: implemented

## Problem

随着仓库增长至 10 个工作区包、200+ 个服务端 SQLite/HTTP 测试与 240 个 Web E2E 用例，原[选择性并行 CI 与分片复用决策](2026-10-25-selective-parallel-ci.md)中的四组拓扑（`unit` 仅 2 分片、`e2e` 不分片）出现明显瓶颈：

1. **服务端测试重复冷启动与单文件拖尾**：每次 `createClinMeshRuntime()` 都在全新临时 SQLite 上重复执行 125+ 份 SQL 迁移（并附带冗余 `PRAGMA integrity_check`）、重算 `computeOperationCatalogHash()` 的全量 Zod JSON Schema，以及串行执行 10 次 Better Auth `scrypt` 密码哈希；单份 12,615 行的 `outpatient-workflow-http.test.ts` 与 7,031 行的 `role-workspaces.test.tsx` 锁死文件粒度分片下限。
2. **E2E 单机串行与无缓存重复构建**：`e2e` 未分片且每用例冷启动完整服务；`.github/workflows/ci.yml` 缺少 PR 并发取消导致旧提交争抢配额；`.turbo/cache` 与 `~/.cache/ms-playwright` 未持久化，每次 `checks` 与浏览器作业都从零编译和下载 Chromium；`turbo.json` 中 `test.dependsOn: ["^test"]` 使包单测无谓串行。
3. **新拆分子包未入路由且指纹过粗**：`packages/data-foundation` 与 `packages/agent-mirage` 尚未纳入 `scripts/ci/ci.ts` 的 `testPackages` 与受影响包分流，且纯后端源码修改仍使不加载后端代码的 `browser` 合同缓存失效。

## Decision

在保留[选择性并行 CI 与分片复用决策](2026-10-25-selective-parallel-ci.md)中的保守净差异核验、主线 `push` 全量门禁、`verify` 失败关闭门禁、Tailwind 候选扫描指纹与 `@surgery-flow` 无分片隔离的前提下，部分取代其原四组 2 分片／单 `e2e` 布局并引入服务端测试模板快照：

1. **五组扩容分片、并发取消与任务解耦**：
   - `.github/workflows/ci.yml` 增加顶层 `concurrency`（PR 组启用 `cancel-in-progress: true`，`main`/`master` 的 `push` 保持 `false`）。
   - 将 `unit` 解耦为 `unit-server`（`@clinmesh/server` 独占 `1/4`..`4/4`）与 `unit`（其余 9 个工作区包与 `test:scripts` 走 `1/2`、`2/2`）；将 `e2e` 扩容为 `1/4`..`4/4`（`--grep-invert=@surgery-flow` 按分片执行，`@surgery-flow` 固定在 `1/4` 分片常规集合通过后无分片独立执行，保持零匹配即报错守卫）。全量 PR 总并发作业数为 13（`checks` 1 + `unit-server` 4 + `unit` 2 + `browser` 2 + `e2e` 4），在开源仓库 20 并发配额内留出余量。
   - `turbo.json` 声明 `globalDependencies`（`tsconfig.base.json`、`package.json`、`pnpm-lock.yaml`）、移除 `test` 的 `^test` 依赖并显式关闭 `test` 与 `@clinmesh/docs#build` 的任务缓存（`@clinmesh/web#build` 沿用 `apps/web/turbo.json` 显式输入与环境配置），确保包级单测并发启动且不会因仓内跨包输入（`data/manifests/**`、`docs/**`、`apps/cli/**`）命中陈旧缓存。
2. **持久化缓存与细粒度路由／指纹**：
   - `.github/actions/ci-setup/action.yml` 默认关闭 `.turbo/cache`，仅在 `pull_request` 的 `checks` 作业显式启用，按锁文件、`turbo.json`、`tsconfig.base.json` 哈希与作业作用域持久化 `.turbo/cache`（加速 `typecheck` 与各包构建，保持主线 `push` 永不读写构建与测试缓存）。
   - `.github/actions/ci-stage/action.yml` 在 `browser`/`e2e` 未命中 `ci-success` 时按 `@playwright/test` 版本缓存 `~/.cache/ms-playwright`；命中且缓存目录存在 `chromium*` 时，`scripts/ci/ci.ts` 保持指纹命令不变但实际仅执行 `playwright install-deps chromium` 跳过浏览器下载，缓存空缺时自动回退完整安装。
   - `scripts/ci/ci.ts` 将 `packages/data-foundation` 与 `packages/agent-mirage` 纳入 `testPackages`，在 `tests` 模式下按实际归属将 `apps/server/` 测试路由到 `unit-server`（与 `stageInputs` 严格对齐，杜绝跨组陈旧复用），并新增保守的 `backend-packages` PR 分流（纯 `packages/data-foundation/src/**` 改动运行全量 `checks`、`unit-server` 4 分片、受影响包单测与关联的 `settings-data-governance.spec.ts`；纯 `packages/agent-mirage/src/**` 改动运行全量 `checks`、`unit-server` 4 分片与 `@clinmesh/agent-mirage` 单测；若混合修改受管后端包测试则自动并入对应包及其下游依赖；删除、配置变更、混合改动或主线 `push` 仍回退 `full`）。成功复用升级至 `v2` 指纹：`browser` 排除纯后端源码的 blob 哈希（仍保留路径模式并扫描 Tailwind 候选类），`unit-server` 与 `unit` 互不因对方独立测试文件正文修改而失效。
3. **服务端冷启动优化与模板 SQLite 快照**：
   - 通用安全优化（生产与测试共享）：缓存不可变 `computeOperationCatalogHash()` 结果；`applyMigrations()` 改为直接读取 `schema_migration` 计数而不触发冗余全库 `PRAGMA integrity_check`（保留 `paymentCutover` 原子切换时的完整 `integrity` 门禁）；仅缓存默认不可变 `drizzle/` 目录的 SQL 与校验和；`IdentityService.seedSyntheticAccounts()` 并发派发缺失合成账号的 `/api/auth/sign-up/email`，在保持每账号独立随机盐与完整 `scrypt` 强度的前提下并行利用 libuv 线程池。
   - 显式测试专用选项与物理隔离模板：`openClinMeshDatabase()`、`IdentityService` 与 `createClinMeshRuntime()` 接受显式可选且默认关闭的 `databaseSynchronous`、`passwordHasher` 与 `createBaselineRuntime` 参数，生产入口与认证／CSRF／Origin／迁移生命周期测试均不传任何测试覆盖，继续执行默认 `scrypt` 与完整持久性校验。非认证集成测试与 Playwright `browser-server.ts` 通过 `apps/server/tests/fixtures/test-runtime.ts` 的 `createTestClinMeshRuntime()`，在每个 worker 内懒初始化只读模板快照（仅迁移业务库、完整基线业务库与空迁移目录库 `clinmesh-catalog.sqlite`，均经 `wal_checkpoint(TRUNCATE)` 切回 `journal_mode=DELETE` 封存，并与 DRG 参考库夹具共享模板缓存辅助函数），每用例通过 `copyFileSync` 复制到独立临时文件后按用例 `demoPassword` 重算轻量 salted SHA-256 哈希，保持 100% 物理文件、文件化目录持久化与跨重启状态隔离。
   - 将巨型 `outpatient-workflow-http.test.ts` 按门诊子域拆分为 6 份职责聚焦的测试文件（同步更新 `docs/ontology/outpatient/*.yaml` 绑定引用），将 `apps/web/src/shell/role-workspaces.test.tsx` 拆分为 3 份文件与 1 份 `.fixture.ts` 共享夹具，全部用例数零缩减。

## Alternatives considered

- **在测试中共享单个 `:memory:` 或可写 SQLite 实例并靠事务回滚隔离**：无法覆盖真实 WAL 锁竞争、多连接重启与独立临时文件生命周期，且跨用例状态泄漏与 `pi-durable` 后台任务易引发不稳定失败。
- **通过全局环境变量（如 `NODE_ENV=test`）默认切换轻量密码哈希或关闭 `synchronous`**：会令认证安全测试与生产默认行为脱钩，存在误配泄露到生产路径的风险；显式参数注入并由专门回归测试断言默认值更可靠。
- **使用 `turbo --affected` 替代 `scripts/ci/ci.ts` 的保守分流**：无法表达仓库根 Tailwind 扫描与动态 Vite 构建耦合，且难以保持无 `node_modules` 即可运行的 `plan`/`verify` 门禁。

## Consequences

- 完整 PR CI 墙钟耗时大幅下降（并行分片 + 模板快照 + 持久化缓存），本地服务端单测同步提速 3–5 倍；常规开发与 CI 覆盖率、断言及生产安全基线零妥协。
- 新增 `unit-server` 检查组与 `e2e_shards` 矩阵输出后，所有变更工作流分片或新增后端孤立包的 PR 须同步维护 `scripts/ci/ci.ts`、`scripts/ci/ci.spec.ts` 与 `scripts/ci/ci-cli.spec.ts`。
