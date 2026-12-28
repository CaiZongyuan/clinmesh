# Agent Note: 门诊西药与中成药多张处方、5 味自动拆方与签即流转

Status: implemented

## Problem

原门诊处方模型在数据库层通过 `prescription_active_case_idx` 强制“单病例仅允许一张有效处方”，并且将处方流转与完诊绑定：院内药品收费与药房审方发药往往依赖 `awaiting-medication-payment` 或完诊后推进，单次提交只允许最多 8 味药且禁止混开本院药房与国家参考目录药品。根据中国《处方管理办法》第六条，西药和中成药每张处方不得超过 5 种药品，同时真实公立医院门诊允许医生在同一次接诊内开具多张处方（含院内处方与外延处方分张、补开新处方），处方签署后即可进入收费与药房调剂，不阻塞医生继续完善病历或检查，而药师退回某张处方必须阻止完诊直至该张处方被撤回或修改重签。需求范围见[门诊西药与中成药多张处方需求（Issue #1123）](https://github.com/CaiZongyuan/clinmesh/issues/1123)与[核心数据层与状态机拆分（Issue #1126）](https://github.com/CaiZongyuan/clinmesh/issues/1126)。

本决策部分取代[门诊本院药房与国家参考目录分轨及外延处方零院内账项](./2026-11-05-outpatient-external-prescription-split.md)中“单次提交强制单一履约来源、混源返回 `PRESCRIPTION_MIXED_CATALOG_SOURCES`”的限制，但完全保留其关于外延处方零院内账项、不进入本院收费与药房队列以及保留临床 `MedicationRequest` 事实的约束。

## Decision

1. **多处方存储与批次元数据（`0203_outpatient-multi-prescription.sql`）**：移除单活跃处方唯一索引 `prescription_active_case_idx`，新增 `prescription_case_status_idx (workspace_id, epoch, case_id, status)` 及 `prescription_category`（枚举 `western-or-patent`、`external`、`herbal-decoction`，其中 `herbal-decoction` 预留给后续中药饮片）、`batch_id`、`batch_sequence`、`batch_total` 列。升级历史数据时按明细是否全为国家参考目录回填 `prescription_category`，并将 `batch_id` 回填为 `COALESCE(batch_id, prescription_id)`。
2. **确定性 5 味自动拆方与跨处方安全校验**：在 `@clinmesh/core/medication-safety` 提供纯函数 `splitOutpatientPrescriptionItems`，在单次提交时按原始输入顺序先分流本院药房（`western-or-patent`）与国家参考目录（`external`），再按每张最多 5 味药（`MAX_ITEMS_PER_OUTPATIENT_PRESCRIPTION = 5`）顺序切分，优先输出本院处方再输出外延处方，统一归属同一 `batch_id` 并按 `1..N` 编号；取消旧 8 味药单张上限与混源阻断。正式开具前对“同病例其余有效处方 ∪ 本次提交药品”做跨处方联用冲突与重复给药拦截，单次批量写入原子生成 N 张 `Prescription` 及对应本院 `ChargeItem` / `charge_record`（外延处方仍保持零院内账项）。
3. **签即流转与聚合状态机**：门诊处方签署后即具备收费、审方与调剂资格，不再要求先完成就诊；完诊门禁要求存在至少一张有效处方或有效无需用药结论，且病例内不得残留未处理的 `returned` 处方（需撤回或重签后方可通过）。存在任意有效处方时禁止确认「无需用药」，反之确认「无需用药」后须先撤回方可开具处方。病例对外状态与 `ScenarioRun` 结算统一由有效处方集合聚合推导（`deriveOutpatientCaseMedicationStatus`）：仍处于诊中时保持诊中态，仅在完诊后根据是否存在未缴/未发本院处方推进至 `awaiting-medication-payment`、`awaiting-pharmacy` 或 `completed`。
4. **病例级分批医保结算**：门诊医保试算与结算允许对同一病例中当前待缴的本院处方按批汇总结算；若后续补开新处方，可独立完成新的自费缴费或医保结算。撤回已参与医保结算的处方前须先撤销对应医保结算单，未参与结算或已撤销结算且未发药的处方允许单张独立撤回而不影响同病例已发药的其他处方。
5. **纯复数契约与幂等重放兼容**：公开响应与病例视图统一使用纯复数契约（`prescriptions: [...]` 与 `batchId` / `batchSequence` / `batchTotal` / `category`），不长期保留单数别名字段。为保证历史命令幂等重放不中断，在 `CommandExecutor` 层注册 `normalizeReplayData` 钩子，将旧单数回执 `{ prescription, ... }` 规范化投影为复数数组结构再通过当前响应 schema 校验。
6. **单轨 `ClinicalChangeset` 1→N 提交裂变与全角色工作面闭环**：编辑态维持单组 `prescription-sheet` 草稿（上限 32 味）并在签批预演输出确定性 `prescriptionSplit` 拆方摘要；正式签批与失败恢复/同事接手对账在同一事务内将原草稿组 `G0` 置为 `skipped` 并原子物化 N 条 1:1 绑定单张 `prescriptionId`、`prescriptionMeta` 与隔离 `effects` 的 `committed` 处方组（仅首张承接 `return_source`）。药师局部退回精准命中对应单张处方组，医生「修改后重签」仅回填被退回单张药品且多张退回遵守单草稿槽防覆盖；处方页取消 `lockedSource` 单源锁定并支持同表混选、独立多方卡与「补开新处方」；收费/药房队列与已完诊 `batchId` 同批演化视图全面适配多张处方。

## Alternatives considered

- **继续禁止混开本院与外延药品，要求医生手工分两次提交**：增加接诊操作成本且与本次自动拆方机制割裂；由服务端按来源自动分张后，本院与外延依然各自独立落张、独立遵守计费与调剂边界，同时提升临床效率。
- **在公开响应中长期保留单数 `prescription` 与复数 `prescriptions` 双字段**：容易导致前端、CLI 与测试混用旧字段并遗漏多处方场景（如仅操作第一张处方）；改为一次性切换为纯复数契约，仅在持久化命令重放边界做向后规范化。
- **要求医生必须等所有处方缴费发药完成后才能完诊，或必须完诊后才能缴费**：前者会因患者院外购药或延迟缴费阻塞门诊接诊流转，后者违背中国公立医院“先签先缴、先审先发”的诊中闭环。

## Consequences

- 数据库迁移、纯复数接口、收费/药房按处方独立流转、`CommandExecutor` 历史重放兼容、单轨 `ClinicalChangeset` 1→N 裂变提交/恢复及多张处方全角色前端工作面均已落地，需持续通过 `outpatient-multi-prescription-migration.test.ts`、`outpatient-multi-prescription-http.test.ts`、`outpatient-multi-prescription-changeset.test.ts` 与前端组件单测守卫 `canonicalStateHash`、外键完整性、局部退回隔离与并发版本边界。
- 临床页面与操作入口必须以每张处方 ID 为粒度（例如撤回任意一张未发药的有效处方），避免默认取 `prescriptions[0]` 导致首张已发药后无法撤回其余处方。
- 中药饮片（`herbal-decoction`）拆方与煎服规则不在本次范围，继续由预留分类枚举承接后续独立演进。
