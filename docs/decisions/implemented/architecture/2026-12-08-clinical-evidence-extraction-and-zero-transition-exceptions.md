# Agent Note: 拆出 L2 `clinical-evidence` 模块、临床提示卡并入 `cds`、平台路由迁出 `/api/sim/v1` 与 26 个过渡例外清零

Status: implemented

## Problem

> 注：本记录第 4 节关于 `LEGACY_WORLD_IMPORT_ALLOWLIST`（4 条）基线的表述，已由[全量 17 模块自装配、组合层与零订阅事件总线退役、切片重载与操作面收缩](2026-12-08-full-module-self-assembly-and-slice-runtime.md)进一步演进并部分取代（现行 `LEGACY_WORLD_IMPORT_ALLOWLIST` 已收紧至 `0` 条且 `apps/server/src/composition/` 已永久退役）；第 3 节中 `EXTERNAL_EVIDENCE_SOURCE_PORT` 与 `createUnconnectedExternalEvidenceSourceProvider` 的规范定义所有权已由[11 个院内集成窄端口类型化契约、内置提供方、参考适配器与协议边界门禁](2026-12-08-eleven-narrow-ports-contracts-and-protocol-boundary-gate.md)统一收归内核 `apps/server/src/kernel/capability-ports.ts`（`clinical-evidence/ports.ts` 保留同源重导出并由 `clinical-evidence` 继续提供内置 `internal` 实现；本记录确立的 L2 `clinical-evidence` 模块、`cds` 提示卡归位与零过渡例外继续有效）。

在完成 L0 内核原语建设后，专病智能体平台（DSAP）的 32 条临床能力路由、11 张平台表与核心业务服务仍寄宿在仅支持 `sandbox` 世界的 L3 `case-simulation` 模块下，造成三类架构阻塞：

1. **世界语义错位与 26 个过渡例外**：临床事实总账、外院核实、专病包管理／考卷门禁、临床提示卡、概念词表与跨系统认人隔离区均属于 `['sandbox', 'live']` 双世界临床能力，但在 `his-operation-catalog.test.ts` 中不得不通过 26 个过渡例外容忍其挂载在仅 `sandbox` 的 `case-simulation/http/dsap-routes.ts`；本地检验批次摄取路由亦挂在 `/api/sim/v1/local-ingestion/batches`。
2. **跨模块与跨世界耦合**：事实总账直接实例化 `SyntheticCaseRepository`、`OutpatientCaseRepository` 与 `InpatientAdmissionRepository`，临床提示卡直接依赖 `cds`、`pharmacy` 与专病包服务，专病包考卷在运行期调用 `git` 子进程并直接引用仿真黄金病例包，导致关闭或隔离 `case-simulation` 时平台能力不可用且无法建立清晰的 L2 依赖方向。
3. **跨世界导入棘轮残留**：`composition/dsap-bundle.ts`、`composition/dsap-read-adapter.ts` 与 `modules/agent-runtime/application/agent-output-scorer-service.ts` 因引用寄宿在 `case-simulation` 的 DSAP 类型而滞留在 `LEGACY_WORLD_IMPORT_ALLOWLIST` 中。

## Decision

将 DSAP 临床平台能力从 L3 `case-simulation` 彻底拆出至独立 L2 `clinical-evidence` 模块与 L2 `cds` 模块，清零全部 26 个世界过渡例外并移除运行期 `git` 子进程调用：

1. **新增 L2 `clinical-evidence` 模块（17 模块目录）**：
   - 在 [module-catalog.ts](../../../../apps/server/src/kernel/module-catalog.ts) 注册 `clinical-evidence`（`layer: 2`、`tier: 'domain'`、`worlds: ['sandbox', 'live']`、`disabledRoutePrefixes: []`），同步更新 `data-governance` 规范目录与前端装配设置视图。
   - 在 [apps/server/src/modules/clinical-evidence/](../../../../apps/server/src/modules/clinical-evidence/module.ts) 承接临床事实总账与外院核实、专病包注册／启用／离线考卷门禁、本地来源摄取与跨系统认人隔离区、知识语义与离线知识流水线；在 [table-ownership.ts](../../../../apps/server/src/kernel/table-ownership.ts) 将 8 张平台表（`clinical_fact_verification`、4 张 `disease_pack_*`、3 张 `local_ingestion_*`）归属由 `case-simulation` 迁至 `clinical-evidence`。
   - 专病包考卷门禁移除全部 `child_process` / `git` 子进程调用，统一基于 `static-source-scan`（源码目录不可见时为 `unmeasured`）与 Zone 1 基线清单执行确定性校验，并经可选 `DiseasePackGoldenBaselineProvider` 接入仿真冻结基线对比。
2. **临床提示卡并入 `cds` 并确立单向无环 `cds -> clinical-evidence`**：
   - 将 `ClinicalPromptCardService`、`ClinicalPromptCardRepository`、4 条临床提示卡路由及 3 张表（`clinical_prompt_card_snapshot`、`clinical_prompt_card_dismissal`、`clinical_prompt_safety_block_audit`）迁入 [apps/server/src/modules/cds/](../../../../apps/server/src/modules/cds/module.ts)。
   - `cds` 单向声明 `requires: ['identity', 'hospital-catalog', 'clinical-evidence']` 并仅通过 `clinical-evidence/ports.ts` 读取事实总账与专病包摘要，同时向 `clinical-evidence` 注册消费方定义的窄端口 `DISEASE_PACK_EXAM_SCORER_PORT`（暴露门诊实时评分快照与 `createEphemeralScorer` 临时内存考场算分工厂，消除考场直接构造 `ClinicalScoreService`），保持同层无环。
3. **事实总账经消费方端口解耦与 `external-evidence-source` 窄端口先行**：
   - 在 [clinical-evidence/ports.ts](../../../../apps/server/src/modules/clinical-evidence/ports.ts) 定义 `OUTPATIENT_SUBJECT_RESOLVER_PORT`、`INPATIENT_SUBJECT_RESOLVER_PORT` 与同步查询窄端口 `EXTERNAL_EVIDENCE_SOURCE_PORT`（内置 `internal` 与 `unconnected` 提供方）。
   - `outpatient` 与 `inpatient` 在 `register()` 阶段实现主体解析端口，`case-simulation` 仅在启用时的 `link()` 阶段经 L3→L2 单向挂载合成外院可见病史读取器并在 `shutdown()` 卸载，`clinical-evidence` 与 `cds` 对 `case-simulation` 保持零源码导入。
4. **32 条平台路由迁出与 26 个过渡例外清零**：
   - 原 `case-simulation/http/dsap-routes.ts` 的 32 条路由全部迁出（28 条入 `clinical-evidence/http/routes.ts`，4 条入 `cds/http/routes.ts`），本地批次摄取迁至 `POST /api/his/v1/local-ingestion/batches` 并登记为 `hisOperationCatalog` 的规范高危操作 `local-ingestion.batch.ingest`（`worlds: ['sandbox', 'live']`、`risk: 'high-risk-write'`、`cliPath: ['local-ingestion', 'batch', 'ingest']`），同步更新 `clinmesh-administrator` Skill。
   - 删除 `apps/server/tests/his-operation-catalog.test.ts` 中全部 26 个过渡例外清单并强制断言越界操作为空；同步将 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 中的 `LEGACY_WORLD_IMPORT_ALLOWLIST` 由 7 条收紧至 4 条（移除 `dsap-bundle.ts`、`dsap-read-adapter.ts` 与 `agent-output-scorer-service.ts`）。

部分取代关系：本记录部分取代[模块目录单一真相源、幽灵依赖清理与跨模块／跨世界棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)与[W1 L0 内核原语总览：三阶段装配、Profile v2 世界锁、系统主体与内核时钟／钩子](2026-12-08-w1-l0-kernel-primitives-overview.md)中关于服务端 16 个规范模块目录与 `LEGACY_WORLD_IMPORT_ALLOWLIST`（7 条）历史基线的表述（现行模块目录为 17 个，跨世界导入白名单已收紧至 4 条；上述两份记录确立的目录单真源、三阶段装配与双棘轮门禁机制继续有效）。

## Alternatives considered

- **将临床提示卡与事实总账一并放入 `clinical-evidence`**：提示卡高度依赖 `cds` 的临床评分与事中质控服务，而 `cds` 的评分、质控与指南又依赖事实总账与专病包；若提示卡留在 `clinical-evidence` 会形成 `cds <-> clinical-evidence` 双向环。将提示卡并入 `cds` 后依赖图自然收敛为单向无环 `cds -> clinical-evidence`。
- **把 `POST /api/his/v1/local-ingestion/batches` 列入 `excludedHisRoutes` 而非 `hisOperationCatalog`**：本地批次摄取是管理员可执行的高风险写操作，直接纳入 `hisOperationCatalog` 统一执行幂等键、高危确认、世界校验与 CLI/Skill 漂移守卫更一致。
- **保留运行期 `git log`/`git show` 调用并做容器降级**：运行期子进程依赖源码仓与 `.git` 目录，在生产/容器部署与确定性评估中不可控；直接移除并固定走静态源码扫描，消除外部进程依赖。

## Consequences

- 全部 26 个世界过渡例外清零，32 条 DSAP 平台路由全部归位 L2 双世界模块，关闭或隔离 `case-simulation` 不再阻断专病包、事实总账、临床提示卡、外院核实与 `/api/his/v1/local-ingestion/*` 的 HTTP 能力。
- `case-simulation` 私有表从 32 张收敛为 21 张，`clinical-evidence` 拥有 8 张、`cds` 拥有 7 张，且新建库／旧库升级／备份恢复三条路径的 `canonicalStateHash` 保持确定一致。
- `LEGACY_WORLD_IMPORT_ALLOWLIST` 由 7 条单调收紧至 4 条，`verify-package-boundaries.spec.ts` 新增对 `cds -> clinical-evidence` 单向无环与禁止 `clinical-evidence -> case-simulation` 的回归门禁。
