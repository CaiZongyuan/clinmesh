# Agent Note: 仿真解耦、医技药房后台处理器归位、统一业务时钟接口与外键白名单收紧至 54

Status: implemented

## Problem

在完成全量 17 模块自装配与切片重载后，非仿真工作流在关闭 `case-simulation` 时仍残留四项与仿真耦合的阻塞点：

1. **医技与药房后台 Outbox 处理器仍寄宿在 `case-simulation`**：检验、功能检查、放射、病理、冠脉造影、旧 LIS 及药房备药（`pharmacy.ready`）共 15 类后台处理器由 `case-simulation` 注册；关闭 `case-simulation` 后，医技申请与药房备药事件失去本域消费方，无法正常受理与推进。
2. **业务时钟与参考数据接口仍耦合 `/api/sim/v1/*`**：住院登记、病区护士站、住院医生工作台、住院药房等 5 个住院／药房页面、模块与数据包设置页及临床科研空间共 7 处非仿真调用方仍请求 `/api/sim/v1/scenario-runs/current` 获取业务时间或世代信息；`hospital-catalog` 的 2 条参考数据路由仍挂载在 `/api/sim/v1/reference-data/*`；`diagnostics` 的 4 条影像与病理素材预览路由未按世界守卫，在 `live` 世界也会暴露。
3. **内核业务时钟表在 SQL 层反向依赖仿真定义表**：`scenario_epoch_state` 仍持有指向 `case-simulation` 表 `scenario_definition` 的外键，导致内核 `SqliteEpochClockStateStore.seedEpochState` 曾临时写入 `scenario_definition`，违反内核不得写入仿真表的边界。
4. **共享临床请求主体表归属偏差**：`clinical_request_context` 仍归属 `diagnostics`，使 `billing`（`collection_transaction`）与 `cds`（`clinical_risk_assessment`）对其的 2 条外键被计入跨模块外键白名单（基线 57 条）。

## Decision

医技药房处理器归位，迁出时钟与参考接口，外键白名单降至 54 条：

1. **医技与药房后台处理器归位**：
   - [diagnostics-outbox-handlers.ts](../../../../apps/server/src/modules/diagnostics/application/diagnostics-outbox-handlers.ts) 由 [diagnostics/module.ts](../../../../apps/server/src/modules/diagnostics/module.ts) 在 `link()` 阶段以 `ownerModuleId: 'diagnostics'` 自主注册全部 14 类医技后台处理器（`inpatient.angiography.report`、`lis.process-order` 及检验／功能检查／放射／病理的 `accept`／`start`／`report`）；[pharmacy/module.ts](../../../../apps/server/src/modules/pharmacy/module.ts) 自主注册 `pharmacy.ready`（`ownerModuleId: 'pharmacy'`）；删除原 `case-simulation/application/simulation-outbox-handlers.ts`，`case-simulation` 的 `outboxHandlerCount` 归零。
   - 仿真真值报告解析严格收敛到可选端口 [DiagnosticSimulationResolverPort](../../../../apps/server/src/modules/diagnostics/ports.ts)（仅在 `sandbox` 由 `case-simulation` 注入）；关闭 `case-simulation` 时，医技申请仍照常完成受理（`issued -> accepted -> in-progress`）与药房事件消费，报告生成事件无死信积压，静待真实／外部报告入账。[billing/module.ts](../../../../apps/server/src/modules/billing/module.ts) 的缺消费方策略同步更新为指向 `diagnostics` 与 `pharmacy`。
2. **统一业务时钟查询、参考数据路由迁出与素材预览世界守卫**：
   - 在 [his-operations.ts](../../../../packages/contracts/src/his-operations.ts) 与 [app.ts](../../../../apps/server/src/app.ts) 新增内核目录查询 `workspace.clock.read`（`GET /api/his/v1/workspace/clock`），返回 `{ mode, now, revision }` 并对所有已认证临床／管理岗位开放；同步将住院／药房 5 页、模块与数据包设置页（改用会话上下文工作区世代信息）与临床科研空间共 7 处非仿真调用方迁离 `/api/sim/v1/*`。
   - 将 [hospital-catalog/http/routes.ts](../../../../apps/server/src/modules/hospital-catalog/http/routes.ts) 的 2 条参考数据路由迁至 `GET /api/his/v1/reference-data/releases`（`reference.releases.list`）与 `GET /api/his/v1/reference-data/offline-inventories`（`reference.offline-inventories.list`），登记进 `hisOperationCatalog` 并经 `identity.resolveRequestActor` 执行统一四步网关校验，同步更新 `apps/cli/skills/clinmesh-{shared,administrator}/SKILL.md`。
   - [diagnostics/http/routes.ts](../../../../apps/server/src/modules/diagnostics/http/routes.ts) 中的 4 条影像与病理素材预览路由（`/api/sim/v1/admin/{imaging,pathology}-assets/*`）保留在 `diagnostics`，但仅当 `worldMode === 'sandbox'` 时挂载，`live` 世界不挂载。
3. **表重建去外键、`clinical_request_context` 迁入内核与外键白名单降至 54 条**：
   - 新增表重建迁移 [0137_drop-scenario-epoch-state-definition-fk.sql](../../../../apps/server/drizzle/0137_drop-scenario-epoch-state-definition-fk.sql) 去除 `scenario_epoch_state -> scenario_definition` 外键约束（保留 `scenario_id TEXT NOT NULL`），并在 [database.ts](../../../../apps/server/src/infrastructure/sqlite/database.ts) 登记入 `rebuildReferences` 重建暂停外键检查清单，确保新建库、旧库升级与备份恢复三条路径的 `canonicalStateHash` 确定一致。
   - 删除 [business-clock.ts](../../../../apps/server/src/kernel/business-clock.ts) 中 `SqliteEpochClockStateStore.seedEpochState` 临时写入 `scenario_definition` 的代码；无 `case-simulation` 的切片通过 [hospital-catalog/module.ts](../../../../apps/server/src/modules/hospital-catalog/module.ts) 的 `slice-bootstrap` 独立启动并在零 `scenario_definition` 行下正常提供业务时钟。
   - 在 [table-ownership.ts](../../../../apps/server/src/kernel/table-ownership.ts) 将 `clinical_request_context` 归属迁入 `kernel` 并由 [clinical-request-context.ts](../../../../apps/server/src/kernel/clinical-request-context.ts) 统一收口其 SQL 读写（保留其指向 `outpatient_case` 与 `inpatient_admission` 的 2 条外键作为显式白名单例外）；[verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 的 `LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST` 由 57 条收紧至 **54 条**（去掉场景定义外键 -1，去掉 `billing`／`cds` 指向 `clinical_request_context` 的 2 条外键 -2）。

部分取代关系：部分更新[模块化单体与包加载架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)、[模块目录单一真相源](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)、[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)、[内核 Business Clock](2026-12-08-kernel-business-clock-and-due-scanner.md)、[系统主体原语与报告更正](2026-12-08-system-principals-and-admin-report-correction.md)与[全量模块自装配](2026-12-08-full-module-self-assembly-and-slice-runtime.md)中的 54 条外键基线、表归属与 Outbox 处理器归属，落实[可组合纵向切片](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)的仿真解耦条款。

## Alternatives considered

- **继续把医技后台处理器留在 `case-simulation`，关闭仿真时仅依赖 Outbox 缺消费方策略静默确认**：虽然不产生死信，但医技申请会永久停在 `issued` 待受理状态而非进入 `accepted -> in-progress`，无法支撑真实医院环境下的检查流转；迁回 `diagnostics` 与 `pharmacy` 并以可选端口隔离仿真真值才能使真实流转与仿真生成职责分明。
- **在 `diagnostics/infra` 中为 `clinical_request_context` 添加跨模块 SQL 例外白名单**：违背单库单表所有权边界，且无法防止后续绕过内核直写；抽离薄内核仓储 [clinical-request-context.ts](../../../../apps/server/src/kernel/clinical-request-context.ts) 让 `diagnostics` 与内核共享受控访问面，不引入任何新 SQL 例外。
- **把 4 条素材预览路由迁入 `case-simulation`**：素材读取直接复用 `diagnostics` 拥有的 `ImagingStudyReader` / `PathologySlideReader` 通道与资产库，保留在 `diagnostics` 并按 `worldMode === 'sandbox'` 条件挂载即可零重复实现且保证 `live` 世界零暴露。

## Consequences

- 关闭 `case-simulation` 后，切片可在零 `scenario_definition` 行的数据库中正常启动，提供 `GET /api/his/v1/workspace/clock` 与 `/api/his/v1/reference-data/*`，并照常消费医技与药房后台 Outbox 流转。
- 全部 7 处非仿真前端调用方不再请求 `/api/sim/v1/*`，4 条素材预览路由仅在 `sandbox` 挂载，`LEGACY_CROSS_MODULE_FOREIGN_KEY_ALLOWLIST` 永久收紧至 54 条并由静态与迁移门禁守卫。
