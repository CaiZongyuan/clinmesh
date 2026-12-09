# Agent Note: 服务端启动分级校验只读参考库、医院包定向查药与开发准备并行加速

Status: implemented

## Problem

在完成 Web 构建 Turbo 缓存与 DRG 离线重复启动物理校验快路径（见[DRG 离线资料重复启动采用物理全校验快路径](2026-12-03-drg-repeat-startup-physical-verification.md)）后，本机重复执行 `pnpm dev:server` 仍耗时约 26–28 秒，且每次修改后端代码触发 `tsx watch` 热重启都需要 17–20 秒。剖析 `createClinMeshRuntime()` 与 `pnpm db:prepare` 发现三个集中热点：

1. **启动期全库流式哈希与物理页扫描（约 9 秒）**：`createClinMeshRuntime()` 每次只读挂载 `.data/clinmesh-reference.sqlite` 时无条件调用全量 `verifyReferenceDatabase`，对约 30.6 万行正式表执行 `PRAGMA integrity_check`、`PRAGMA foreign_key_check` 与外部 `localeCompare` 归并重算整库 `contentHash`。
2. **医院包基线构建两次无过滤全表扫药（约 5.4 秒）**：`HospitalPackService.#resolveReferenceSnapshots` 为解析默认医院包所需的 3 条基线药品编码，调用了无编码过滤的 `medicationProducts(releaseId)`，将 26.9 万行医保药品全量读出并逐行 Zod 解析；同时 `ScenarioService` 构造函数在注入 `hospitalCatalog` 时还预先构建了后续从未被读取的 `#hospitalBaseline`，使全表扫药在每次启动各执行两次。
3. **开发准备串行重算与急切加载（约 7 秒）**：`development-database-prepare.ts` 顶层静态导入全部同步／编译模块拖慢 `--migrations-only`，指南与参考／DRG 两条互不相交的准备链路串行运行，`inspectGuidelineRelease` 对锁定来源重复做二次 `readPinned` SHA-256，且 `runDrgRulesPrepare`／`prepareDevelopmentDrgRules` 对已物化不可变 DRG v2 规则包每次仍重新编译来源 JS 并二次装载。

本决策由 [Issue #668](https://github.com/CaiZongyuan/clinmesh/issues/668) 交付。

## Decision

在不修改 SQLite 参考库 schema（保持 `schemaVersion = 11`）、不改写既有 `contentHash` 口径且不引入弱校验磁盘信任标记的前提下，实施三项收口（部分演进[流式导入与校验 Reference Release](../simplification/2026-11-23-stream-reference-release-import.md)中关于服务启动只读校验默认模式的约定，现行运行与运维合同归[部署指南](../../../guides/deployment.md)）：

1. **只读参考库启动校验分级**：`verifyReferenceDatabase(database, { mode })` 默认保持 `'full'`（`reference-db verify` CLI 与既有直接调用方语义零变化），新增 `'metadata'` 模式，仅核验迁移版本与校验和（`verifyReferenceMigrations`）、离线清单登记哈希（`verifyOfflineInventories`）以及 `reference_release` 元数据 schema 与 `sourceCount` 一致性。`createClinMeshRuntime()` 默认采用 `referenceDatabaseVerifyMode: 'metadata'`（与业务库 `verifyMigrations` 和指南库只读启动校验粒度对齐），并通过 `CLINMESH_REFERENCE_VERIFY_MODE=metadata|full`（默认 `metadata`）支持按需在启动期启用全库严格核验。
2. **医院包基线定向查药与消除死构**：扩展 `listReferenceMedicationProducts` 及 `ReferenceDataReader.medicationProducts` 的 `codings` 参数支持省略 `version`（按 `(system, code)` 查询），在 `reference_medication_product` 现有 `UNIQUE (release_id, system, system_version, code)` 索引上通过递增 `system_version` 步进扫描获取该 `system` 的全部版本后精确回表，保持多版本重复编码报错语义不变且无需新增数据库迁移；`HospitalPackService.#resolveReferenceSnapshots` 仅请求当前医院包 `baselineMedications` 所需的去重 `referenceProductCode` 集合；`ScenarioService` 在注入 `hospitalCatalog` 时不再预构未使用的 `#hospitalBaseline`。
3. **开发准备零妥协并行化、去重与快速 watch 入口**：`development-database-prepare.ts` 将指南、DRG 同步、DRG 规则与参考同步改为按需动态导入，并经 `Promise.allSettled` 并行执行互不相交的指南准备与参考／DRG 准备链路（双链路同时失败时抛出 `AggregateError` 完整保留两侧异常）；`inspectGuidelineRelease` 先顺序登记全部 `pins` 并消除已读文件的二次 `readPinned` 哈希，再以有界并发（8）校验来源与剩余文件，同时保证正常返回顺序与并发失败时的最小清单索引错误确定性；`runDrgRulesPrepare` 仅在调用方传入受控部署审核（`review`）时，于锁定离线输入字节校验通过且已存在不可变目录的 `manifest.json` 身份与锁定输入哈希一致后，经 `loadReviewedDrgRules` 一次性完成 `review.manifestSha256`、`program.json`/`groups.jsonl` 哈希与覆盖率核验并跳过重复 JS 编译（未传入审核的独立制包与无审核准备路径仍强制全量编译并逐字节比对 `manifest.json`）；新增 `apps/server` 的 `dev:fast` 与根脚本 `pnpm dev:server:fast`（`turbo` 缓存构建 Web + `db:prepare --migrations-only` + `tsx watch`），保持 `dev` 与 `dev:prepared` 既有合同不变。
   - `dev:prepared` 的准备步骤由[本机开发启动配置与离线资料准备](../process/2026-12-09-development-bootstrap.md#decision)更新为完整的 `db:prepare`。

## Alternatives considered

- **为 `HospitalPackService` 保留全表读取并常驻内存缓存**：仍需在首次冷启动读取并解析 26.9 万行药品占用可观内存与约 2.7 秒耗时，而医院包基线实际仅引用个位数基线药品编码。
- **通过磁盘 mtime／信任戳文件在默认 `pnpm dev:server` 中跳过指南与 DRG 准备校验**：与[DRG 离线资料重复启动采用物理全校验快路径](2026-12-03-drg-repeat-startup-physical-verification.md)确立的物理防篡改边界冲突，单字节篡改或链接替换无法即时发现；改为默认保留 100% 加密核验（靠去重与并行提速）并另提供显式 `pnpm dev:server:fast` 入口。
- **完全移除 `createClinMeshRuntime()` 中的参考库校验**：会导致参考库迁移落后、离线清单登记篡改或发布元数据损坏在服务启动阶段漏检，因此保留 `'metadata'` 级强制校验并支持 `CLINMESH_REFERENCE_VERIFY_MODE=full` 显式升级。

## Consequences

- `createClinMeshRuntime()` 启动不再在常规开发与运行期扫描 30.6 万行重算整库 SHA-256 或全表扫描 26.9 万行药品，热重启与冷启动初始化耗时显著收敛；同时 `reference-db verify`、`reference:sync`、`CLINMESH_REFERENCE_VERIFY_MODE=full`、指南准备与 DRG 准备的完整防篡改核验语义全部保留。
- 若排查只读参考库底层行级内容篡改或 FTS 物理页损坏，应显式运行 `pnpm --filter @clinmesh/server reference-db verify` 或设置 `CLINMESH_REFERENCE_VERIFY_MODE=full` 启动服务；若新增医院包基线对参考数据的读取字段，须确保 `#resolveReferenceSnapshots` 同步纳入对应定向编码集合。
