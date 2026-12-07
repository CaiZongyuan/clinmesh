# Agent Note: CI 文档站与本体构建按路径分流及生产启动解耦

Status: implemented

## Problem

在[五组扩容分片与缓存决策](2026-12-03-ci-sharding-caching-and-server-test-snapshot.md)落地后，仍有两类非必要耦合拖慢日常交付与离线运行：

1. **纯业务 PR 重复构建文档站并跑文档门户单测**：CI `checks` 阶段对所有非纯文档 PR 无条件执行全量 `pnpm build`（触发关闭缓存的 `@clinmesh/docs#build` 与本体包构建），`unit` 阶段也在 `full` 与 `frontend` 模式下无条件运行 `@clinmesh/docs` 组件单测与 `apps/docs/scripts/project-doc-site.spec.ts`，导致仅改服务端、住院前端或后端数据包的纯业务 PR 承担多余的文档门户投影与 jsdom 单测开销。
2. **生产启动耦合离线资料同步且打包存在运行期阻断**：`apps/server/package.json` 的 `start` 脚本在启动 `node dist/index.js` 前串行执行 `node dist/drg-reference-sync.js && node dist/guideline-prepare.js`，使断网／离线环境无法直接启动已构建服务；实测编译产物直跑时还暴露出两项缺陷——`apps/server/vite.config.ts` 内联 `@earendil-works/pi-ai` 时 Rollup 对 `@anthropic-ai/sdk/internal/node.mjs` 丢弃内置模块绑定生成未定义的 `child_process: cp` 引用，以及 `apps/server/src/index.ts` 的模块顶层 `await` 与 `ModuleHost` 懒加载可选模块回引入口 chunk 形成 ESM 未决顶层 `await` 死锁（退出码 13）。

## Decision

在保留[选择性并行 CI](2026-10-25-selective-parallel-ci.md)与[五组扩容分片](2026-12-03-ci-sharding-caching-and-server-test-snapshot.md)确立的保守差异核验、主线 `push` 全量兜底、`verify` 失败关闭与本地 `pnpm check` 全量行为的前提下，新增文档路径分流并解耦生产启动（执行矩阵见[测试策略](../../../TESTING.md#github-ci-的检查选择与并行)）：

1. **与文档工作流单一口径的 CI 路径过滤**：在 `scripts/ci/ci.ts` 导出与 `.github/workflows/docs.yml` `on.pull_request.paths` 一致的 `DOCS_PORTAL_TRIGGER_PATHS` 清单及零外部依赖 glob 匹配器（保持 `plan`/`verify` 无 `node_modules` 可运行），完整覆盖文档门户直接导入与构建依赖闭包——包括 `packages/contracts/src/**`（含 `his-operations`、`agent-capabilities`、`agent-sessions`、`artifacts` 等子路径）与 `packages/core/src/**`，同时保持纯业务路径（`apps/server/**`、`apps/cli/**`、`packages/data-foundation/**`、`packages/agent-mirage/**` 与非门诊 `apps/web/src/features/inpatient/**` 等）的 `docsPortal: false` 快路径；在 `CiPlan` 增加必填布尔字段 `docsPortal`（主线 `push`、缺完整 diff、非 `A`/`M`/`D` 状态、不安全路径与共享测试入口回退一律失败关闭为 `true`）；`scripts/ci/ci.spec.ts` 直接解析 `.github/workflows/docs.yml` 的 `on.pull_request.paths` 断言两者完全一致，阻止日后漂移。
2. **按 `docsPortal` 精确过滤构建与文档门户单测**：根 `package.json` 保持 `pnpm check`、`pnpm build` 与 `pnpm test:scripts` 全量不变，拆出 `test:scripts:core`（9 份非文档仓库脚本单测，支持 `--shard`）与 `test:scripts:docs`（单文件 `apps/docs/scripts/project-doc-site.spec.ts`），由 `ci.spec.ts` 校验三者文件集合严格划分。当 `docsPortal === false` 时，`checks` 改跑 `turbo run build --filter=!@clinmesh/docs --filter=!@clinmesh/ontology`（保留 `doc-sync` 静态链接与本体校验），`unit` 在 `full` 模式排除 `@clinmesh/docs` 并改跑 `test:scripts:core`，在 `frontend` 模式省略 `--filter=@clinmesh/docs`；当 `docsPortal === true` 时，`full` 保留全量 `build`、`@clinmesh/docs` 与 `test:scripts`，`frontend`（首分片无分片调用 `test:scripts:docs`）与 `backend-packages` 均纳入全量 `build`、`@clinmesh/docs` 与 `test:scripts:docs`。由于实际命令列表进入成功复用指纹，纯业务 PR 后续追加文档路径改动时 `checks` 与 `unit` 自动失效重跑。
3. **生产 `start` 与 `init:reference-data` 解耦及打包修复**：`apps/server/package.json` 将 `start` 收敛为 `node dist/index.js`，将 DRG 离线参考同步与临床指南准备合并为显式命令 `init:reference-data`（`node dist/drg-reference-sync.js && node dist/guideline-prepare.js`），并在根 `package.json` 新增同名转发脚本（部署顺序见[部署指南](../../../guides/deployment.md#生产构建与-nodejs-直跑)）。同时在 `apps/server/vite.config.ts` 将直接运行时依赖 `/^@earendil-works\/pi-ai(?:\/|$)/` 设为 `external`，并将 `apps/server/src/index.ts` 启动流程封装进 `main()` 消除顶层 `await` 死锁，确保编译产物在断网环境下可直接启动并独立运行 `init:reference-data`。

## Alternatives considered

- **在 `scripts/ci/ci.ts` 运行期动态解析 `.github/workflows/docs.yml`**：会使纯函数 `createCiPlan` 依赖仓库磁盘文件，且 `plan` 作业无 `node_modules` 不能引入 YAML 解析库；静态导出清单配合 `ci.spec.ts` 直接解析 `.github/workflows/docs.yml` 强制比对同样满足单一口径且保持零依赖纯函数边界。
- **在 `docsPortal: false` 时一并跳过 `doc-sync` 或 `@clinmesh/ontology` 单测**：两者均在数秒内完成，且能在纯业务改动移动源码或破坏本体锚点时即时阻断；仅跳过重型文档站构建、`@clinmesh/docs` jsdom 单测与文档投影脚本单测即可获得主要提速并守住快速静态防线。
- **用 `pnpm test:scripts:core && pnpm test:scripts:docs` 串联根 `test:scripts`，或对单文件 `test:scripts:docs` 传 `--shard`**：串联命令会破坏 `pnpm test:scripts --shard=1/2` 参数透传，而 Vitest 对单文件传 `--shard=1/2` 会直接报错退出；保留完整 `test:scripts` 并在 `frontend` 首分片与 `backend-packages` 无分片调用 `test:scripts:docs` 兼顾本地全量与 CI 分片语义。
- **为 `start` 增加跳过同步的环境变量开关而非拆出 `init:reference-data`**：服务端默认启动仍会隐式触发联网准备与写副作用，显式拆分初始化与进程启动命令更符合离线部署边界。

## Consequences

- 纯业务 PR 在 `checks` 与 `unit` 跳过文档站／本体包构建、`@clinmesh/docs` 单测与 `project-doc-site.spec.ts`，缩短 CI 反馈时间；触及任一文档门户依赖路径的 PR（涵盖 `full`、`frontend`、`backend-packages`）及主线 `push` 保持完整覆盖，本地 `pnpm check` 与 `pnpm test:scripts` 行为不变。
- 日后调整 `.github/workflows/docs.yml` 的 `on.pull_request.paths` 或增删根脚本测试时，须同步维护 `scripts/ci/ci.ts` 的 `DOCS_PORTAL_TRIGGER_PATHS` 或根 `package.json` 的 `test:scripts:*`，否则 `scripts/ci/ci.spec.ts` 门禁将直接报错阻断漂移。
- 生产环境执行 `pnpm --filter @clinmesh/server start` 不再隐式同步离线 DRG 参考与临床指南，首次部署或更新离线资料需显式运行 `pnpm init:reference-data`；外置 `@earendil-works/pi-ai` 依赖 `apps/server/node_modules` 中的直接运行时依赖解析，同时减少了服务端打包体积与构建耗时。
