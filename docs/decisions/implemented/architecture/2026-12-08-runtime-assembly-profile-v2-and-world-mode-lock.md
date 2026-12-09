# Agent Note: Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵

Status: implemented

## Problem

> 注：本记录关于仅暴露 11 端口基础能力矩阵与 `LIVE_WORLD_NOT_YET_SUPPORTED` 阶段性阻断的条款，已由[8 项部署策略、服务端加密凭据存储与能力矩阵扩展](2026-12-08-deployment-policy-and-encrypted-credentials.md)（v2 增加可选 `deploymentPolicy`，能力矩阵扩展 `syncStatus`、`plugins`、`deploymentPolicy` 与 `launchSignature`）、[真实世界空库初始化与职工一次性哈希激活](2026-12-08-live-world-empty-init-and-staff-activation.md)及[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)（移除 `LIVE_WORLD_NOT_YET_SUPPORTED`，放开合规初始化后的 `live × specialist-lite` 启动，保留 `WORLD_MODE_MISMATCH`、`LIVE_FULL_HOSPITAL_NOT_ALLOWED`、`LIVE_ADMINISTRATOR_REQUIRED` 与 `LIVE_DEMO_PASSWORD_FORBIDDEN` 零写入拒绝）扩展并部分取代；本记录确立的 Profile v2、`workspace.world_mode` 不可变世界锁与开库前零写入预检继续有效。

在 v1 运行装配配置（`schemaVersion: 1`）下，服务端启动、数据库工作区与管理控制面存在四项结构性缺口：

1. **装配配置缺少世界与窄端口绑定维度**：`.data/runtime-assembly.json` 仅记录 `enabledModules`、`activatedPacks` 与回滚快照，缺少 `worldMode`、`capabilityScope`、`paymentGatePolicy` 及 11 个窄端口的接入绑定定义，无法描述当前实例所处的运行世界与各端口接入等级。
2. **数据库工作区未持久化世界属性**：SQLite `workspace` 表不含 `world_mode` 列，无法在存储层将合成演示库与真实诊疗库物理隔离，也缺少阻断跨世界混库的建库约束。
3. **启动顺序在写入之后才装配模块**：`createClinMeshRuntime` 依次执行建库迁移、安装默认工作区、构造 `DataGovernanceService`（缺失配置文件时自动写盘）、写入场景与合成账号、再启动 `ModuleHost`。若缺失启动前只读校验，配置与数据库世界不一致或尝试以不支持的 `live` 模式启动时，仍会在报错前向数据库或配置文件产生写入。
4. **临床界面缺少面向普通职工的只读能力矩阵出口**：`/api/assembly/v1/profile` 仅对管理员开放且包含装配细节，非管理员职工无法以最小信息面获取 11 个窄端口的只读能力矩阵；前端设置页的响应解析 schema 亦固定绑定 `schemaVersion: 1`。

## Decision

部分取代[模块化单体垂直边界、单库表所有权与双轨包加载装配架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)第 3 节中关于 v1 `Runtime Assembly Profile` 的表述（原有 `core` 与运行期必选 `domain` 模块锁定常驻开启的约束保持不变），并与[ModuleHost 三阶段装配、延迟可选端口代理、世界校验与路由禁用守卫迁入](2026-12-08-module-host-three-phase-assembly.md)及[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)衔接，在内核装配、SQLite 迁移、启动入口、数据治理控制面与前端设置页同步落地四项变更：

1. **`Runtime Assembly Profile` v2 Schema 与 v1 读兼容**：
   - 在共享契约 [runtime-assembly.ts](../../../../packages/contracts/src/runtime-assembly.ts) 定义 11 个窄端口键枚举 `capabilityPortKeySchema`（`staff-identity`、`patient-encounter-feed`、`service-request-feed`、`diagnostic-report-feed`、`critical-alert-status`、`medication-list`、`payment-gate-policy`、`charge-capture`、`external-clinical-write`、`external-evidence-source`、`patient-channel`）及 `capabilityScopeSchema`、`paymentGatePolicySchema`、`capabilityProviderSchema`、`capabilityAccessLevelSchema`、`capabilityBindingSchema`、`capabilityMatrixItemSchema`、`capabilityMatrixResponseSchema`，由服务端 [runtime-assembly.ts](../../../../apps/server/src/kernel/runtime-assembly.ts) 与前端 [schemas.ts](../../../../apps/web/src/features/data-governance/schemas.ts) 共同复用与重导出；服务端在此基础上声明严格校验的 `runtimeAssemblyProfileV2Schema`（`schemaVersion: 2`、`worldMode`、`capabilityScope`、`enabledModules`、`paymentGatePolicy` 默认 `'required'`、`capabilityBindings`、`activatedPacks`、`lastKnownGood`、`lastBootRollback`、`updatedAt`）。
   - `RuntimeAssemblyStore.read()` 通过 `parseRuntimeAssemblyProfile()` 兼容历史 v1 配置文件，在内存中确定性升为 `worldMode: 'sandbox'`、`capabilityScope: 'full-hospital'`、`paymentGatePolicy: 'required'` 且 11 端口均绑定 `{ provider: 'internal', accessLevel: 'full-internal', sourceLabelZh: 'ClinMesh 内置模块' }` 的 v2 结构，读取阶段不改写磁盘；首次调用 `RuntimeAssemblyStore.write()`（包括 [module-host.ts](../../../../apps/server/src/kernel/module-host.ts) 启动落盘或管理接口写入）时以 `schemaVersion: 2` 写回磁盘一次。
   - `PUT /api/assembly/v1/profile` 接受可选 `worldMode` 字段，一旦请求值与当前锁定世界不一致，由 [data-governance-service.ts](../../../../apps/server/src/modules/data-governance/application/data-governance-service.ts) 以 `409 WORLD_MODE_IMMUTABLE` 拒绝且不写入文件；既有模块启停限制保持不变。
2. **不可变 `workspace.world_mode` 列迁移**：
   - 新增迁移 [0135_workspace-world-mode.sql](../../../../apps/server/drizzle/0135_workspace-world-mode.sql)，为 `workspace` 表增加 `world_mode TEXT NOT NULL DEFAULT 'sandbox' CHECK (world_mode IN ('sandbox', 'live'))`。
   - [workspace-repository.ts](../../../../apps/server/src/infrastructure/sqlite/workspace-repository.ts) 直接执行 5 列 `SELECT` 并以 Zod 只读解析 `workspace.world_mode`（遇到未含 `world_mode` 列的 pre-0135 旧库按缺失列错误回退为 `'sandbox'`，不使用 `PRAGMA` 探测），暴露 `listWorkspaceWorldModes()`、`readWorkspaceWorldModesFromFileReadOnly()` 与 `cleanupStaleWorldPreflightSnapshots()`，不提供任何修改 `world_mode` 的方法或接口；新建库、旧库升级与备份恢复三条路径经 `canonicalStateHash` 校验确定一致。
3. **启动前零写入世界校验**：
   - [runtime.ts](../../../../apps/server/src/runtime.ts) 在打开或创建 SQLite 数据库之前，先只读解析装配配置文件（文件缺失时不创建，内存中默认 `worldMode: 'sandbox'`；配置损坏立即报错退出），并对不存在的目标数据库文件或已有数据库文件执行 `assertBootWorldModeCompatible()`（并在迁移前后保留双重校验），严格早于建库迁移、安装默认工作区、构造 `DataGovernanceService`、写入初始场景与合成账号及启动 `ModuleHost`：
     - 已有数据库文件不含非空 `-wal`/`-journal` 旁路文件时（包括 `wal_checkpoint(TRUNCATE)` 遗留的 0 字节 `-wal`），`readWorkspaceWorldModesFromFileReadOnly()` 按需延迟加载 `node:sqlite`（`DatabaseSync` + `mode=ro&immutable=1` URI）直接只读打开原文件并以读写前后 stat 指纹确认无并发修改，零字节复制、零旁路文件创建且不改动目录 `mtime`；仅当存在非空 `-wal`/`-journal` 或快路径期间发生并发写入时，在数据库同级目录创建私有 `0700` `.clinmesh-world-preflight-<pid>-*` 临时目录（绝不使用 `os.tmpdir()`）执行 stat 校验重试快照并在退出时清理；启动前校验通过后由 `cleanupStaleWorldPreflightSnapshots()` 清扫上次异常终止遗留的旧格式或已退出 PID 的 `.clinmesh-world-preflight-*` 同级目录，跳过仍存活 PID 对应的并发目录（拒绝启动时不触碰目录）。
     - `CreateClinMeshRuntimeOptions` 不再暴露可覆盖 `workspace.world_mode` 的 `currentWorld` 启动项，确保生产运行时身份网关世界与 `workspace.world_mode`、`ModuleHost.worldMode` 严格一致。
     - 配置 `worldMode` 与任一现有 `workspace.world_mode` 不一致时（含尚未应用 `0135` 的历史库行按 `'sandbox'` 判定），直接抛出 `WorldModeBootError('WORLD_MODE_MISMATCH')` 拒绝启动；
     - 全部工作区与配置一致为 `'live'`，或空库（不存在的目标库文件／零工作区行）配 `worldMode: 'live'` 时，直接抛出 `WorldModeBootError('LIVE_WORLD_NOT_YET_SUPPORTED')` 拒绝启动；
     - 上述拒绝路径均不进入 `ModuleHost` 安全模式，既不创建新数据库文件，也不对已有数据库文件、数据目录库或装配配置文件产生任何字节写入。
4. **11 端口能力矩阵双出口与前端设置页 v2 解析兼容**：
   - 在 [runtime-assembly.ts](../../../../apps/server/src/kernel/runtime-assembly.ts) 提供纯函数 `computeCapabilityReadOnly(provider, accessLevel)` 与 `buildCapabilityMatrix(bindings)`：仅当 `provider !== 'unconnected'` 且 `accessLevel` 为 `'L3-controlled-write'` 或 `'full-internal'` 时 `readOnly` 为 `false`，其余全部组合（含 `L0.5-upload`、`L1-readonly`、`L2-context-launch` 及 `unconnected`）一律为 `true`。
   - [routes.ts](../../../../apps/server/src/modules/data-governance/http/routes.ts) 保持 `GET /api/assembly/v1/profile` 仅对管理员开放（未登录 `401`、非管理员 `403`）并在响应中返回 v2 `desiredProfile` 与 11 项 `capabilityMatrix`；新增 `GET /api/assembly/v1/capabilities`，对所有已登录职工开放（未登录 `401`），经 `capabilityMatrixResponseSchema` 严格仅输出 `{ items: [{ portKey, provider, accessLevel, readOnly, sourceLabelZh }] }`，不暴露装配细节或密钥。
   - 同步更新前端 [schemas.ts](../../../../apps/web/src/features/data-governance/schemas.ts) 解析 v2 装配配置与 `capabilityMatrix`，保持管理员“模块与数据包”设置页视觉与交互不变。

## Alternatives considered

- **将世界一致性校验延迟到 `ModuleHost.boot()` 阶段执行**：此时 `runtime.ts` 已完成默认工作区安装、`DataGovernanceService` 自动生成默认配置文件以及场景与合成账号写入，会破坏跨世界零写入隔离底线；将只读校验前置到迁移完成之后、所有安装写入之前，可确保失败启动零落盘副作用。
- **读取历史 v1 配置文件时立即回写磁盘升级为 v2**：会在世界校验拒绝启动或纯只读检查场景产生隐式文件写入，违背拒绝启动零写入原则；改由内存升级与首次正常写盘升级一次，同时兼顾零手工迁移与严格只读语义。
- **直接向普通职工开放 `GET /api/assembly/v1/profile`**：会向非管理员暴露模块启停配置、数据包绑定及回滚诊断细节；独立提供最小输出面的 `GET /api/assembly/v1/capabilities` 可在不放宽管理员边界的前提下向全员提供 11 项只读能力矩阵。

## Consequences

- 历史 v1 装配配置文件无需人工迁移即可被自动解析为 `sandbox × full-hospital` 的 v2 结构并在首次写入时落盘升级；`PUT /api/assembly/v1/profile` 无法篡改已锁定的 `worldMode`。
- `workspace.world_mode` 与启动前只读世界校验共同守卫数据库物理隔离：世界不一致以 `WORLD_MODE_MISMATCH` 阻断且保持数据库与装配文件零写入；持久化 `workspace.world_mode` 已由[服务端网关读取真实 workspace.world_mode、上下文世界字段扩展与 CLI 本地拦截](2026-12-08-gateway-and-cli-world-mode-enforcement.md)接入服务端身份网关、上下文响应与 CLI 本地预检。W1 阶段的 `LIVE_WORLD_NOT_YET_SUPPORTED` 阻断已由[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)移除并放开合规初始化后的 `live × specialist-lite` 启动，v2 `deploymentPolicy` 与扩展能力矩阵由[8 项部署策略与服务端加密凭据存储](2026-12-08-deployment-policy-and-encrypted-credentials.md)补齐。
- 管理员装配视图与全体已登录职工只读接口共享同一 11 端口能力矩阵计算规则，前端管理员设置页在 v2 响应下保持渲染与保存交互兼容。
