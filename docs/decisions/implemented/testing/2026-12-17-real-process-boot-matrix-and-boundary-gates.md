# Agent Note: 真实进程装配启动矩阵与边界静态门禁恢复

Status: implemented

## Problem

1. 既有 `w2-18` 与 `w3-13` 启动矩阵仅在进程内调用 `createClinMeshRuntime` / `app.request`，未通过真实服务端入口启动独立 Node 进程，未覆盖“不带助手”组合与无模型启动（`SYS-05`），且在 `frontend`、`tests` 等窄 CI 计划下会被跳过，未能拦住 `agent-runtime` 在缺失门诊或医技模块时的启动崩溃、`NODE_ENV=production` 下合成账号播种触发 Better Auth 限流，以及 `createClinMeshServerRuntime` 对持久化 `full-hospital` 配置强制回补已禁用领域模块的缺陷。
2. `verify-package-boundaries.ts` 此前将模块 SQL 表所有权检查缩窄为仅检查两张 `Case Truth` 表，并移除了 `verifyInTransactionHookBoundaries` 静态检查入口与对应单测；静态检查本身也无法单独发现“发布者被切片禁用但订阅者仍无条件注册同事务钩子”的运行期装配故障。

## Decision

1. **按真实启用状态连接可选依赖与持久化切片**：
   - [agent-runtime/module.ts](../../../../apps/server/src/modules/agent-runtime/module.ts) 仅在 `linkContext.isModuleEnabled('outpatient')` 为真时通过 `linkContext.ports.tryResolve(OUTPATIENT_PORT)` 绑定 `outpatientPortRef` 与事件订阅，避免将禁用模块的懒代理当成可用服务；同事务钩子订阅统一通过 `linkContext.kernel.inTransactionHooks` 与 `linkContext.isModuleEnabled('diagnostics')` 守卫。
   - [identity-service.ts](../../../../apps/server/src/modules/identity/application/identity-service.ts) 在沙盒批量播种合成演示账号时改用服务端内部 `auth.api.signUpEmail`，避免 `NODE_ENV=production` 下公开 HTTP `auth.handler` 触发 `/sign-up/email` 限流而阻断启动。
   - [runtime.ts](../../../../apps/server/src/runtime.ts) 在 `serverMode && preBootProfile !== undefined` 时向 `ModuleHost.boot` 启用 `allowDomainSubset`，使真实服务入口严格遵守持久化 `runtime-assembly.json` 禁用 `agent-runtime` 等领域模块的配置，不强制回补。
2. **新增独立进程启动矩阵与必跑 CI 作业 `boot-matrix`**：
   - 新增 [sys-01-sys-05-preset-boot-matrix.test.ts](../../../../apps/server/tests/sys-01-sys-05-preset-boot-matrix.test.ts)，以真实服务入口 [index.ts](../../../../apps/server/src/index.ts) 启动独立 Node 进程（独立临时目录、隔离临时 SQLite、系统分配回环端口、零模型环境变量），覆盖 `full-hospital`、`specialist-lite`、`p-01`、`p-02`、`p-03` × 带助手／不带助手 10 组合读取 `/api/his/v1/operations`（`SYS-01`）与无模型启动全部五套装配（`SYS-05`）。
   - 在 [ci.ts](../../../../scripts/ci/ci.ts)、[.github/actions/ci-stage/action.yml](../../../../.github/actions/ci-stage/action.yml) 与 [.github/workflows/ci.yml](../../../../.github/workflows/ci.yml) 新增并行阶段 `boot-matrix`（运行 `pnpm test:boot-matrix`），纳入所有计划（含 `docs`、`tests`、`frontend`、`backend-packages`、`full`）及 `verify` 汇总，并显式禁止该阶段复用或保存同一 PR 的 `ci-success` 成功记录，确保每次合入都实际执行真实进程启动矩阵。
3. **恢复静态门禁并补齐禁用发布者装配测试**：
   - 在 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 与 [verify-package-boundaries.spec.ts](../../../../scripts/verify/verify-package-boundaries.spec.ts) 完整恢复基于 `TABLE_OWNERSHIP_MANIFEST` / `TABLE_PREFIX_OWNERSHIP` 的跨模块 SQL 归属与 `subModule` 隔离检查，以及 `verifyInTransactionHookBoundaries` 静态检查入口与全套单测。
   - 新增 [kernel-hook-disabled-publisher-assembly.test.ts](../../../../apps/server/tests/kernel-hook-disabled-publisher-assembly.test.ts)，动态枚举所有声明 `subscribesHooks` 的模块并在禁用可选发布者的最小合法切片中执行真实 `register -> link -> start -> close`，同时以无守卫假模块反向负例验证 `InTransactionHookError(HOOK_NOT_DECLARED_FOR_PUBLISH)` 拦截有效。

衔接[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](../architecture/2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)与[CI 文档站与本体构建按路径分流及生产启动解耦](2026-12-07-ci-docs-portal-path-split-and-startup-decoupling.md)。

## Alternatives considered

- **将启动矩阵串行塞入 `checks` 作业**：会拉长 `checks` 关键路径耗时，且把构建/静态检查与真实进程启动强耦合；拆为并行 `boot-matrix` 作业并在全部计划（含纯文档）无缓存必跑，既保证每次合入都产生真实的进程启动证据，又提供清晰的检查项可见性。
- **仅靠静态检查保证同事务钩子安全**：静态分析可校验声明、方向与同层无环，但无法证明订阅者在部分模块关闭的切片下不会无条件注册钩子，必须以禁用发布者装配测试与反向负例互补。

## Consequences

- 每次合入（所有计划含纯文档，且不复用历史成功记录）都会在 CI 并行实跑 `boot-matrix` 作业，真实进程启动退化、模型缺省阻断或禁用发布者钩子崩溃均在合入前被阻断。
- `verify:boundaries` 重新在全仓强制执行跨模块 SQL 归属（含 `subModule` 与 `Case Truth`）与同事务钩子声明、方向及同层无环约束。
