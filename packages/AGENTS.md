# AGENTS.md — Shared packages

补充根 [AGENTS.md](../AGENTS.md)，适用于 `packages/`。

## Dependency direction

```text
contracts <- core
   ^ ^ ^ ^
   | | | +-- openui (3 isolated subpaths: /validator, /clinical, /patient)
   | | +---- ontology
   | +------ data-foundation
   +-------- agent-mirage (optional)

ui (independent UI primitives & tokens) <- openui (/clinical, /patient)
```

- `contracts`：跨 wire/runtime 的 Zod schema、Operation/Tool Catalog、DTO 与 FHIR 辅助类型；禁依赖 React 或任何平台 API，禁止把变量命名为 `window`（触发边界静态扫描）；顶层变量初始化只构造值，不注册或修改共享状态（生产构建会删除未引用的声明）。
- `core`：领域纯函数、状态规则、query key 工厂与无平台 API client；只可依赖 `contracts` 与无平台库。
- `ontology`：兼容 Ontology Plus 11 模型 YAML 格式的解析器、双层校验器（结构一致性 + `hisOperationCatalog` / 源码实现绑定校验）与业务对象中心确定性投影；只可依赖 `contracts` 与无平台库，不依赖 React 或服务端数据库。
- `data-foundation`：独立于 Agent 运行时、Web 与 Hono 的统一数据治理底座（`clinmesh.asset.v1` / `clinmesh.contract.v1` / `clinmesh.pack.v1` 校验与 Frictionless/ODCS 3.2 导出、SQLite `DataCatalogStore`、`BlobStorePort`（Local + S3/R2 SigV4）、`ArtifactDistributionPort`（Local / S3 / Hugging Face / HTTPS）、本机凭据库、`ReferenceProviderPort`、`DataPackManager`、SQL on FHIR v2、可选 DuckLake 湖仓与外部 Recipe Runner 协议）；仅可依赖 `contracts` 与 Node 基础设施库，禁导入 React、Hono、`ui`、`agent-mirage` 或 `apps/server`。
- `agent-mirage`：可选 Mirage 只读 VFS 探索（6 个挂载点 + `SessionProfile` `hide` 策略硬隐藏 `Case Truth`/`Hidden Fact` + 拒绝 POSIX 写）与虚拟 `clinmesh` CLI（写操作严格经 `OperationClient` 路由回 `CommandExecutor` / `hisOperationCatalog`）；只可依赖 `contracts` 与 Mirage / `pi-durable` 包，不进入核心 HIS 启动强依赖，禁导入 `data-foundation`、React、Hono、`ui` 或 `apps/server`。
- `ui`：Web 视觉 primitives、外观主题 token 与 `@ui-sdk/react` 无障碍交互模式；不依赖 `core`、`ontology`、`data-foundation`、`agent-mirage` 或医院业务概念。
- `openui`：声明式 OpenUI（`cm-openui-v2`）共享运行时，严格按三子路径物理隔离：
  - `@clinmesh/openui/validator`：纯 Node/运行时校验器与 AST 安全守卫，仅依赖 `contracts`、`@openuidev/lang-core` 与 `zod`，零 React/DOM/`chart.js`，可供服务端 L2 `outpatient` 与 L4 `agent-runtime` 共同导入；
  - `@clinmesh/openui/clinical`：医生临床助手懒加载渲染器与 `chart.js` 图表组件，不依赖患者子路径或业务模块；
  - `@clinmesh/openui/patient`：患者预问诊懒加载渲染器、9 类受控交互控件（含纯 JSX `<svg>` 三视图 `BodyAtlas`、无框快捷胶囊／多选 `ChoiceCards`、`TimelinePills`、带分级表情滑轨 `ScaleSlider`、`NumberInputCard`、`MedicationCheckCard`、`DocumentUploadCard`、`ConflictResolveCard`、`ConfirmCard`）与受控 `PrevisitIntakeActionContext`，永久零 `chart.js`、零职工导航与临床写控件。

## Package rules

- 每个包声明直接导入的外部依赖，共享版本走 `pnpm-workspace.yaml` catalog；导出源码子路径入口（避免根 barrel 放大客户端 bundle），禁止依赖其他包的构建产物。
- 测试放在包内 `tests/` 或同目录 `*.test.ts`；新增共享抽象前须至少存在两个真实消费者，单一消费者优先保留包内私有实现。
