# Agent Note: 从源头移除产品页面与生成内容中的“合成/仿真”标注

Status: implemented

## Problem

医院各岗位工作站、患者端、科研空间与导出产物长期存在大量“合成/仿真”文字标注，来源分散在三处：服务端生成内容与参考种子（岗位账户名、外院原件机构名、分诊主诉与执行人、检验报告结论模板、默认患者姓名与医保方案、医院配置包耗材与药事规则、内置参考服务与厂商名）、前端页面与中英文文案（收费、医保、DRG、挂号、住院、语音设置、科研队列、组件目录、导出横幅与患者库）以及用于事后掩盖这些标注的显示期正则剥离（`report-conclusion.ts`、`inpatient-report-format.ts`、`inpatient-report-body.tsx`、`doctor-queue-module.tsx`、`doctor-case-controller.tsx`、`care-operations-workspace.tsx`、`inpatient-surgery.tsx`、`workspace-shell.tsx`、`research-space.tsx` 及四处服务端名称清洗函数）。同一事实一处生成、多处剥离，既降低界面成熟度，又增加维护分叉。

同时，产品内部分“合成/仿真”字样属于有意保留边界：技术术语“语音合成”、仿真管理功能入口名（如“仿真管理”“自动交接”“AI 患者”）、医院产品身份名称（“ClinMesh 临床仿真医院”“安康市临床仿真医院”）、数据分区合规提示、内部提示词、迁移脚本与仓库/公开文档站对外定位。

## Decision

1. **从源头改为真实医院常规叫法**：
   - 统一清理 `apps/server/src`、`packages/contracts/src/insurance.ts`、`packages/data-foundation/src/fhir-pipeline/index.ts`、`data/hospital-packs/cn-renhe-general/`、`data/manifests/preview-reference-seed.json` 以及 `apps/web/src` 中进入产品页面或导出产物的“合成/仿真”标注与对应英文文案（`synthetic`/`simulated`/`Synthea`），采用减法原则，不新增替代性免责说明；岗位账户显示名仅保留岗位名。
   - 同步更新 `apps/server/tests/fixtures/reference-data/` 下两份内置参考 CSV 与三份 release 清单，使用 `importReferenceDataRelease` 重算 `BUILTIN_RELEASE_CONTENT_HASH` 并将 `BUILTIN_RELEASE_ID` 更新为 `clinmesh-hospital-reference-fixture-2026-12-21`；`data/manifests/preview-reference-seed.json` 同步重算 `preview-reference-seed.manifest.json` 校验值，保留 `releaseId: clinmesh-preview-reference-seed-v1` 以避免牵动三份已签名专病包的 `versionRange` 约束。
2. **删除显示期剥离逻辑**：移除 `apps/web/src/features/outpatient/report-conclusion.ts`（四个调用方直接读取 `report.conclusion.trim()`），删除前端与服务端仅用于剥离“合成/仿真/Synthetic”前缀或免责句的正则清洗与条件过滤；`formatLabReferenceRange` 仅保留原有的尾随单位 `1` 清洗职责。
3. **内置参考数据随启动幂等同步，不迁移已生成临床内容**：
   - `laboratoryCnPublicationPolicyVersion` 升级至 `clinmesh-laboratory-defaults-v4`，使既有数据库重启后由 `ensureDefaultServices()` 自动重发默认检验服务及新模板；
   - `IdentityService.seedSyntheticAccounts` 在 `sandbox` 模式下按“仅当现值精确匹配旧默认名”的原则幂等更新 `user.name`；`case-simulation` 的 `ScenarioService.#syncDefaultDisplayNames` 在既有 Epoch 启动路径上幂等更新 `Practitioner.name` 与 `Location`（`location-laboratory` 及各岗位工作区）显示名，不覆盖人工修改过的名称，也不违背 FHIR 模块资源归属边界；
   - `data/manifests/dsap-golden-baseline.json` 同步更新 `authoredPackHash`（`8f46ade9...` → `be343784...`），因专病病例包去标注变更了编译产物哈希，10 例临床评估与 4 道门禁结果保持零差异；
   - 既往已生成的病例资料、外院原件、分诊记录与报告保持原样，不执行临床内容迁移。
4. **严格保留排除项与内部标识**：不重命名代码标识符、类型名、路由、数据库列、日志与注释；保留“语音合成”、仿真管理入口名、医院名称、`Synthea` 工具技术名、`模拟核定`（非“合成/仿真”字样）、模型内部提示词、数据分区合规提示、`data/manifests/acceptance-cases.json`（SYS-04 冻结哈希）、`apps/docs/`，以及三项涉及法定/教学/未审免责语义的 `z.literal` 合同常量（留待统筹裁决）。

## Alternatives considered

- **继续在前端和接口展示层扩展正则剥离**：能立即遮盖旧库历史数据，但无法解决导出产物、API 响应与新生成记录的根源问题，还会把同一文案约束复制到越来越多页面，因此放弃。
- **编写 SQL 迁移改写已生成的临床记录（病例、外院原件、分诊、报告）**：会改变已审计/冻结的临床快照语义，超出本票范围且违反“不迁移已生成临床内容”的约束，因此放弃。
- **同时升级 `clinmesh-preview-reference-seed-v1` 到 `v2`**：会连带要求修改并重签三份 `apps/server/disease-packs/*/manifest.json` 制品及其考卷证据，代价远超文案清理；且该种子仅在运行期装载入内存 SQLite，因此保留原 `releaseId` 并仅重算载荷 SHA-256。
- **同步重命名全仓 `synthetic*` 代码标识符、路由与数据库列**：改动面极大、破坏对外接口与历史迁移脚本，且不改变产品界面体验，因此明确不做。

## Consequences

- 新生成的账户、患者默认姓名、黄金病例外院原件、分诊记录、检验报告结论、医保方案、PCI 数据与医院配置包可见条目均不再携带“合成/仿真”声明；既有 `sandbox` 数据库重启后自动同步账户显示名、科室位置与默认检验目录模板。
- 旧数据库中在修复前已生成的极少数历史临床内容（如旧报告结论或旧外院原件）因取消了显示期剥离，将继续原样显示历史原文，符合“不做临床内容迁移”的边界。
- 面向真实医院常规叫法的单测、配置包校验和冠心病门诊旅程 Playwright 断言替代了原先断言“合成/仿真”标签的旧测试。
- 因 `preview-reference-seed.json` 载荷变更但保留 `releaseId`，后续若该种子被持久化至外部参考库，须先分配新 `releaseId`（内存加载路径不受影响）。
