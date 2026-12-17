# Agent Note: 服务端按 Project References 拆分类型检查与 CI 并发控峰

Status: implemented

## Problem

`@clinmesh/server` 的 `tsconfig.json` 将 `src/**/*.ts`（600+ 文件）与 `tests/**/*.ts`（390+ 文件）合入单个 `tsc --noEmit` 进程。在 Node 24 默认约 4096 MB 的 V8 老生代堆上限下，全量类型检查峰值驻留内存超过 4.38 GB 并触发 `Ineffective mark-compacts near heap limit` 溢出（退出码 134），导致 GitHub CI `checks` 作业失败，且本地开发者须手工注入 `NODE_OPTIONS=--max-old-space-size=8192`。同时，根 `pnpm typecheck` 未限制 Turborepo 并发度，在 16 GB 内存的 `ubuntu-latest` runner 上与 `@clinmesh/web`、`@clinmesh/docs` 并发启动多个 `tsc` 进程会叠加内存峰刺。

## Decision

- 在 `apps/server/` 新增基于 TypeScript Project References 的双配置拆分，同时保留原有 `apps/server/tsconfig.json` 供编辑器统一索引：
  - `apps/server/tsconfig.src.json`：仅覆盖 `src/**/*.ts` 与 `src/**/*.json`，启用 `composite: true`、`declaration: true`、`emitDeclarationOnly: true`，将生成的 `.d.ts` 与增量 `tsBuildInfoFile` 写入 `node_modules/.cache/typecheck/`（自动被 Git、oxlint、Vitest 与包边界扫描忽略，不污染 `dist/` 或源码目录）。
  - `apps/server/tsconfig.tests.json`：通过 `references: [{ "path": "./tsconfig.src.json" }]` 消费已生成声明，以 `noEmit: true` 校验 `src/**/*.d.ts` 与全部 `tests/**/*.ts`，避免在测试类型检查阶段重复解析并校验全部 `src` 实现体。
- `apps/server/package.json` 的 `typecheck` 拆为串行执行 `typecheck:src && typecheck:tests`，两者在默认 Node 24 堆下峰值 RSS 均降至约 3.3 GB 且可直接通过；脚本同时通过跨平台 `node --max-old-space-size=6144 ./node_modules/typescript/bin/tsc` 显式预留增长裕度，不依赖宿主 shell 的 `NODE_OPTIONS` 环境变量语法。
- 根 `package.json` 的 `typecheck` 将 Turborepo 并发度限制为 `turbo run typecheck --concurrency=2`，CI `checks` 作业经 `scripts/ci/ci.ts` 直接复用同一 `typecheck` 命令，防止 16 GB runner 上多包重型 `tsc` 同时叠峰；相关约束纳入 `scripts/ci/ci.spec.ts` 回归守卫。

## Alternatives considered

- **仅提高 `NODE_OPTIONS=--max-old-space-size=8192` 而不拆分 tsconfig**：无法降低单进程内存占用，且随服务端代码与测试继续增长仍会再度触顶，并在并发运行其他包 `typecheck` 时逼近 16 GB runner 物理上限。
- **不启用 Project References，仅把 `tests/**/*.ts` 拆成多批平铺 `tsconfig`**：每批测试仍会经源码导入重新加载全部 `src/**/*.ts`，单批峰值 RSS 仍接近 3.9–4.0 GB（余量不足 200 MB）且重复检查 `src` 多次拉长总耗时。
- **在 `tsconfig.base.json` 放宽严格检查或跳过测试类型检查**：违反零放宽纪律，会掩盖服务端测试与真实接口签名漂移。

## Consequences

- `apps/server` 生产代码与全部测试的类型检查在默认 Node 堆下（`env -u NODE_OPTIONS pnpm typecheck`）均可完整通过，且保持与原单一 `tsconfig` 相同的严格模式与接口覆盖。
- 声明缓存位于 `apps/server/node_modules/.cache/typecheck/`；`pnpm install` 若清理该目录，下次 `typecheck:src` 会自动冷重建，不影响正确性。
- 后续在 `apps/server/src` 新增非 `.ts` 静态导入资产（如新扩展名）时，需同步纳入 `apps/server/tsconfig.src.json` 的 `include`。
