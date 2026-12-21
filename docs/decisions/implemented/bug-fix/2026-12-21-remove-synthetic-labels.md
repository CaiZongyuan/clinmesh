# Agent Note: 从源头移除产品页面与生成内容中的“合成/仿真”标注

Status: implemented

## Problem

医院各岗位工作站、患者端、科研空间与导出产物长期存在大量“合成/仿真”文字标注，来源分散在三处：服务端生成内容与参考种子（岗位账户名、外院原件机构名、分诊主诉与执行人、检验报告结论模板、默认患者姓名与医保方案、医院配置包耗材与药事规则、内置参考服务与厂商名、错误消息与内部组 ID 展示文本）、三项直接渲染于临床页面的免责常量（`SIMULATION_TRIAL_DISCLAIMER_ZH`、`SURGICAL_CONSENT_DISCLAIMER`、`SYNTHETIC_PACKAGE_INSERT_DISCLAIMER`）、前端页面与中英文文案，以及事后掩盖这些标注的显示期正则剥离逻辑。同一事实一处生成、多处剥离，既降低界面成熟度，又增加维护分叉。

同时，产品内部分“合成/仿真/模拟”字样属于有意保留边界：技术术语“语音合成”与浏览器“合成器”、仿真管理功能入口名（如“仿真管理”“仿真交接”“AI 患者”）、医院产品身份名称（“ClinMesh 临床仿真医院”“安康市临床仿真医院”及英文 `ClinMesh Synthetic General Hospital`）、医保办业务术语“模拟核定”及其英文、智能体上下文“模拟”运行模式标识、数据分区合规提示、内部测试指南常量 `SYNTHETIC_TEST_GUIDELINE_DISCLAIMER_ZH`、模型内部提示词、迁移脚本、仓库文档与公开文档站定位。

## Decision

1. **从源头改为真实医院常规叫法**：
   - 统一清理 `apps/server/src`、`packages/contracts/src/{insurance,his-operations}.ts`、`packages/data-foundation/src/fhir-pipeline/index.ts`、`data/hospital-packs/cn-renhe-general/`、`data/manifests/preview-reference-seed.json`、`apps/web/src` 与 `scripts/dev/journey-handoff.ts` 中进入产品页面或导出产物的“合成/仿真”标注与对应英文文案（`synthetic`/`simulated`），移除身份标注语境下的 `Synthea` 并保留数据来源工具技术名（如 `Synthea Provider`、`全部 Synthea 模块`）。采用减法原则，不新增替代性说明；岗位账户显示名仅保留岗位名。
   - 同步清理 `scenario-service.ts`（`'Synthetic medication lot'` → `'Medication lot'`）、`outpatient-registration-service.ts`（4 处英文错误消息去掉 `synthetic`/`Synthetic`）、`pci-selection-evidence.ts`（展示文本去掉裸露的内部组 ID `synthetic-pci-stent-3.0x18`，保留 `id` 字段）及 `synthetic-patient-library.tsx`（英文侧 `revision.model === 'synthetic'` 映射为 `'Built-in template'`）。
   - 同步更新 `apps/server/tests/fixtures/reference-data/` 下两份内置参考 CSV 与三份 release 清单（`hospital-reference-release.json`、`nhc-services-release.json`、`nhsa-medication-products-release.json`），使用 `importReferenceDataRelease` 重算 `BUILTIN_RELEASE_CONTENT_HASH`，并统一将三份清单 `releaseId` 日期与 `createdAt` 对齐至 `2026-12-21`。
   - `data/manifests/preview-reference-seed.json` 重算 `preview-reference-seed.manifest.json` SHA-256，保留 `releaseId: clinmesh-preview-reference-seed-v1` 以避免牵动三份已签名专病包的 `versionRange` 约束；`data/manifests/dsap-golden-baseline.json` 同步更新 `authoredPackHash`（`8f46ade9...` → `be343784...`），10 例临床评估与 4 道门禁结果零差异。
   - `data/hospital-packs/cn-renhe-general/pack.json` 保留 `version: 2026-12-01.r1`：因 `HospitalPackService.createBaselineForEpoch` 在启动既有数据库时严格要求解析 `epoch_pack_binding` 冻结的版本号，而 `resolveHospitalPackDir` 仅支持单目录 `data/hospital-packs/<packId>/pack.json`，若原地改版本且不留旧目录会导致既有库重启抛出 `EPOCH_BOUND_PACK_UNRESOLVABLE`。耗材名与药品限制说明不持久化至 SQLite，运行时直接读取 `pack.json`。
2. **处理三项页面显示的免责常量并保留已持久化旧值兼容**（标识符名保持不变）：
   - `SIMULATION_TRIAL_DISCLAIMER_ZH`（`packages/contracts/src/knowledge-claims.ts`）：文案改为 `'未经医生审核'`，保留“自动核验、尚未经医生审核”的状态语义；因 `clinical_prompt_card_snapshot.card_json` 持久化保存卡片快照，读取侧通过 `trialDisclaimerZhSchema` 将历史 `'未经医生检查，仅用于仿真'` 自动规范化为 `'未经医生审核'`。
   - `SURGICAL_CONSENT_DISCLAIMER`（`packages/contracts/src/inpatient-surgery.ts`）：新生成的知情同意书不再包含免责行与 `disclaimer` 字段；`inpatientSurgicalConsentDocumentSchema` 将 `disclaimer` 放宽为可选（仍校验旧字面量），前端 `inpatient-surgery-consent.tsx` 仅在已签署历史文书携带该字段时原样显示。
   - `SYNTHETIC_PACKAGE_INSERT_DISCLAIMER`（`packages/contracts/src/medication-safety.ts`）：`hospital-pack-compiler.ts` 不再写入 `disclaimer` 字段，`medicationPackageInsertSchema` 将 `disclaimer` 放宽为可选以兼容 `hospital_service_catalog` / `outpatient_catalog` 的 `config_json` 中已持久化的旧说明书（避免触发 `.catch(undefined)` 丢弃整份说明书）；前端 `medication-package-insert-sheet.tsx` 移除免责渲染与 `showDisclaimer` 参数。
   - 同步更新 CLI 运行时技能说明（`apps/cli/skills/clinmesh-{doctor,inpatient}/SKILL.md`）与 `apps/cli/tests/skill-commands.test.ts` 中对应的输出契约描述。
3. **删除显示期剥离逻辑与死代码**：移除 `apps/web/src/features/outpatient/report-conclusion.ts`（四个调用方直接读取 `report.conclusion.trim()`），删除前端与服务端仅用于剥离“合成/仿真/Synthetic”前缀或免责句的正则清洗与条件过滤（`formatLabReferenceRange` 仅保留尾随单位 `1` 清洗）；删除零引用的 `doctorQueueCheckComplaint` 并内联退化为 `.trim()` 的 `cleanClinicalLabel` / `cleanClinicalName`。
4. **内置参考数据随启动幂等同步（覆盖全部 sandbox 装配），不迁移已生成临床内容**：
   - 将“仅当现值精确匹配旧默认名才幂等更新”收敛为 `hospital-catalog` 导出的纯 helper `syncDefaultDisplayNames(fhir, context, accounts)`，由资源实际 owner 传入自身 scoped `fhir` 调用：`case-simulation` 在 `ScenarioService.ensureInitialEpoch` 调用，未启用 `case-simulation` 的 sandbox 装配（如 `previsit-only`、`specialist-lite`）在 `hospital-catalog/module.ts` 启动的 `hasEpochState` 分支调用，遵守 `CROSS_MODULE_WRITE_FORBIDDEN`；
   - `IdentityService.seedSyntheticAccounts` 在 `sandbox` 模式下按精确旧默认名同步 `user.name`；
   - `laboratoryCnPublicationPolicyVersion` 升至 `clinmesh-laboratory-defaults-v4`，既有库重启后自动重新发布默认检验服务与新模板；
   - `inpatient-pci-data.ts` 的 `#prepareLaboratories` 在旧检验的 `reportTemplate`、`nationalService.display`、`laboratoryService.reportDefinition.conclusionTemplate` 与 `referenceRange.text` 精确等于旧默认值时幂等升级，不覆盖人工修改。
5. **明确保留项（按类别与理由）**：
   - 技术术语：“语音合成”、浏览器渲染“合成器”。
   - 仿真功能入口名：“仿真管理”“仿真交接”“AI 患者”及 `case-simulation` 模块名。
   - 医院产品身份名称：“ClinMesh 临床仿真医院”“安康市临床仿真医院”及英文 `ClinMesh Synthetic General Hospital`。
   - 医保预结算业务术语与模型运行模式标识：医保办“模拟核定”及其英文（`Simulated assessment`）、智能体上下文“模拟”运行模式标识（`Simulated`）。
   - 工具来源技术名：`Synthea Provider`、`全部 Synthea 模块`。
   - 内部合规与隔离约束：数据分区标签（`仅合成/公开资产`）、仅用于测试指南且不在页面显示的 `SYNTHETIC_TEST_GUIDELINE_DISCLAIMER_ZH`、`data/manifests/acceptance-cases.json`（SYS-04 冻结哈希）、模型内部提示词、迁移脚本、代码标识符/类型名/路由/数据库列/日志与注释、`apps/docs/` 对外定位。

## Alternatives considered

- **继续在前端和接口展示层扩展正则剥离**：无法解决导出产物、API 响应与新生成记录的根源问题，还会把同一文案约束复制到多个页面，因此放弃。
- **编写 SQL 迁移改写已生成的临床记录（病例、外院原件、分诊、报告、已签署同意书）**：会破坏已审计/冻结的临床快照语义，违反“不迁移已生成临床内容”的约束，因此放弃。
- **直接将 `SIMULATION_TRIAL_DISCLAIMER_ZH` / `SURGICAL_CONSENT_DISCLAIMER` / `SYNTHETIC_PACKAGE_INSERT_DISCLAIMER` 改为严格拒绝旧字面量**：会导致旧库重启读取 `clinical_prompt_card_snapshot`、已签署手术同意书或已写入 `config_json` 的药品说明书时校验失败或被 `.catch(undefined)` 静默吞掉，因此采用“状态标签读时规范化、历史文书与旧说明书字段可选兼容”。
- **原地递增 `cn-renhe-general` 版本号且不留旧版目录**：会触发 `HospitalPackService.createBaselineForEpoch` 抛出 `EPOCH_BOUND_PACK_UNRESOLVABLE`，导致所有既有库无法启动；而引入多版本内置包存储结构超出文案修复范围，因此保留 `2026-12-01.r1` 并记录缓存风险。
- **同时升级 `clinmesh-preview-reference-seed-v1` 到 `v2`**：会连带要求修改并重签三份 `apps/server/disease-packs/*/manifest.json` 制品，代价远超文案清理，且该种子仅装载入内存 SQLite，因此保留原 `releaseId` 并仅重算载荷 SHA-256。
- **仅在 `case-simulation` 中同步 `Location` / `Practitioner` 显示名**：在 `previsit-only` 等不含 `case-simulation` 的 sandbox 装配下会导致 `user.name` 与岗位/工作区名分裂，因此提取共享 helper 交由各自 owner 调用。

## Consequences

- 新生成的账户、患者默认姓名、黄金病例外院原件、分诊记录、检验报告结论、功能检查基线结论、医保方案、PCI 数据与医院配置包可见条目均不再携带“合成/仿真”声明；新提示卡标为 `'未经医生审核'`，新知情同意书与新编译药品说明书不再附带“合成/仿真”免责。
- 全部 sandbox 装配（含 `full-hospital` 与 `previsit-only`）既有数据库重启后均同步账户显示名、执业人员名、科室与岗位工作区名及默认检验目录；重跑 `inpatient.pci-data.prepare` 会幂等升级旧默认 PCI 检验文案。
- 已持久化的旧状态提示卡在读取时自动规范化为 `'未经医生审核'`；已签署的历史知情同意书原样保留并显示其 `disclaimer`；旧库历史药品说明书仍可正常解析且界面不再显示免责声明；旧库历史临床记录因移除前端剥离将原样显示原文。
- 因 `cn-renhe-general` 保留 `2026-12-01.r1` 且 `preview-reference-seed.json` 保留 `clinmesh-preview-reference-seed-v1`：若某部署环境已将旧版 `cn-renhe-general@2026-12-01.r1` 写入本地包缓存 `.data/packs/` 或持久 `DataCatalogStore`，升级后需清理旧缓存或后续另立票支持多版本内置包；若 `preview-reference-seed.json` 未来持久化至外部参考库，须先分配新 `releaseId`。
