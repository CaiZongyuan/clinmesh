# AGENTS.md — Shared packages

补充根 [AGENTS.md](../AGENTS.md)，适用于 `packages/`。

## Dependency direction

```text
contracts <- core
   ^ ^
   | +-- ontology
   +---- data-foundation

ui (independent UI primitives & tokens)
```

- `contracts`：跨 wire/runtime 的 Zod schema、Operation/Tool Catalog、DTO 与 FHIR 辅助类型；禁依赖 React 或任何平台 API，禁止把变量命名为 `window`（触发边界静态扫描）。
- `core`：领域纯函数、状态规则、query key 工厂与无平台 API client；只可依赖 `contracts` 与无平台库。
- `ontology`：兼容 Ontology Plus 11 模型 YAML 格式的解析器、双层校验器（结构一致性 + `hisOperationCatalog` / 源码实现绑定校验）与业务对象中心确定性投影；只可依赖 `contracts` 与无平台库，不依赖 React 或服务端数据库。
- `data-foundation`：独立于 Agent 运行时、Web 与 Hono 的统一数据治理底座（`clinmesh.asset.v1` / `clinmesh.contract.v1` / `clinmesh.pack.v1` 校验与 Frictionless/ODCS 3.2 导出、SQLite `DataCatalogStore`、`BlobStorePort`（Local + S3/R2 SigV4）、`ArtifactDistributionPort`（Local / S3 / Hugging Face / HTTPS）、本机凭据库、`ReferenceProviderPort` 与 `DataPackManager`）；仅可依赖 `contracts` 与 Node 基础设施库，禁导入 React、Hono、`ui`、`agent-mirage` 或 `apps/server`。
- `ui`：Web 视觉 primitives、外观主题 token 与 `@ui-sdk/react` 无障碍交互模式；不依赖 `core`、`ontology`、`data-foundation` 或医院业务概念。

## Package rules

- 每个包声明直接导入的外部依赖，共享版本走 `pnpm-workspace.yaml` catalog；导出源码子路径入口（避免根 barrel 放大客户端 bundle），禁止依赖其他包的构建产物。
- 测试放在包内 `tests/` 或同目录 `*.test.ts`；新增共享抽象前须至少存在两个真实消费者，单一消费者优先保留包内私有实现。
