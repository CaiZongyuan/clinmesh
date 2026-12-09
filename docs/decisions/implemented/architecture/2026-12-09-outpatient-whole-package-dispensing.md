# Agent Note: 门诊整包装开方与住院最小单位拆零双轨包装模型

Status: implemented

## Problem

ClinMesh 早期药品目录在门诊处方与住院医嘱之间共用单一 `unit`（如 `片`、`粒`、`支`）与单一 `priceFen` 字段：

1. 门诊处方开立、收费与发药均被迫以最小给药单位（如 `14 片`）记账与展示，既不符合中国公立医院「门诊按整包装（盒／瓶／支）开方发药、住院按最小单位拆零摆药」的真实药事规范，也让医生与 Agent 在按常规习惯提交 `quantity: 1` 或 `2` 时在界面呈现出 `1 片` / `2 片` 的明显临床失真。
2. `billing-context-adapter.ts` 读取处方收费明细时直接连接 `outpatient_catalog.price_fen`，若直接把 `outpatient_catalog.price_fen` 改为整盒价会同步破坏住院拆零计价、PCI 目录准备和历史 `v1`/`v2` 场景；反之若仅改前端展示单位不改计费与扣库换算，则会造成「按盒收费却只扣 1 片库存」或「收费队列单价与医保结算冻结单价不一致」的账实分裂。
3. 门诊安全校验若仍直接比较 `quantity <= maximumDailyQuantity * courseDays`，在整包装模式下会放宽 14–100 倍上限（如 100 片/瓶硝酸甘油允许开 24 瓶）；同时多剂量预充笔（如甘精胰岛素 `3mL:300IU/支`）存在「扣库按 1 支、剂量容量按 30 × 10 IU」的物理拆解差异。

## Decision

在不新增 SQLite 表、不破坏住院拆零与存量旧场景的前提下，采用「底层保留最小单位账本 + 可选 `outpatientPackage` 门诊整包装语义」双轨模型：

1. **目录与医院包结构化换算**：`outpatient_catalog.price_fen` 与 `config_json.unit` 严格保持最小给药／库存单位（`片`／`粒`／`支`／`瓶`／`mL`），保证住院医嘱、PCI 共享目录、护士给药与 `inventory_lot` 最小单位库存零破坏；医院包与契约 `@clinmesh/contracts/medication-safety` 新增可选 `outpatientPackage`（`{ unit, packSize, priceFen, doseUnitsPerPackage? }`），由 `hospital-pack-compiler.ts` 编译并随 `scenario-service.ts` 写入 `outpatient_catalog.config_json`；未声明 `outpatientPackage` 的历史 `v1`/`v2` 场景自动回退为 1:1 行为。
2. **共享纯函数安全上限与推荐盒数**：`@clinmesh/core/medication-safety` 与 `@clinmesh/core/order-set-screening` 统一通过 `medicationPackageDoseCapacity`（`doseUnitsPerPackage ?? packSize ?? 1`）折算整包装安全上限 `max(1, ceil(maxDoseUnits / packageDoseCapacity))` 与医嘱组套门诊开方盒数，并提供 `recommendOutpatientPackageQuantity`（支持半片与非整数剂量按疗程向上取整）与 `inferReferencePackageUnit`（从国家参考目录 `packageDescription` 末尾推断外包装展示单位）。
3. **开立快照冻结、计费单价统一与按盒扣最小单位库存**：门诊临床目录（`catalogSlice`）面向医生和 Agent 暴露整包装 `unit`、`priceFen`、`baseUnit` 与 `outpatientPackage`；正式签发在 `prescription_item.medication_snapshot_json` 冻结 `{ unit, packSize, baseUnit }`、在 `prescription_item.unit_price_fen` 冻结整包装单价、并在 FHIR `MedicationRequest.dispenseRequest.quantity` 写入整包装数量与单位；`billing-context-adapter.ts` 的 `listPrescriptionChargeLines` 改为优先读取冻结 `unit_price_fen`（`?? catalog.price_fen`）与快照 `unit`，与 `charge_record.total_fen` 及 `outpatient-insurance.ts` 医保结算完全对齐；药房队列投影各批次 `availablePackages = floor(quantity_on_hand / packSize)`，发药命令按整包装登记 `dispensed_quantity` 与 `MedicationDispense.quantity`，同时原子按 `quantity * packSize` 扣减 `inventory_lot`、`InventoryItem.netContent` 并写入最小单位 `InventoryMovement`。
4. **AI 工具摘要与前端薄层联动**：`agent-his-tools.ts` 的 `catalog.clinical.read` 紧凑输出扩至 50 条并保留 `strength`、`packageDescription`、`unit`、`outpatientPackage`、`priceFen` 与默认疗程／数量，同时修正 `reference.medications.search` 字段投影；门诊开方弹窗、药房工作台与收费明细展示对应包装单位、推荐盒数提示与按盒可发库存校验，保持对上层工作台重构面的最小触达。

当前完整业务契约由[处方、医嘱与药事合同](../../../architecture/orders-and-pharmacy.md)与门诊本体规则 `RULE-PHARMACY-DISPENSE-ELIGIBILITY` 拥有。

## Alternatives considered

- **直接将 `outpatient_catalog.unit` 与 `price_fen` 改为整盒并新增住院拆分字段**：住院医嘱、PCI 共享目录、`inpatient-orders.ts` 和全部住院单测均以 `unit`／`price_fen` 为最小单位基线，反向改造冲击面大且极易破坏住院拆零摆药与 DRG 计费回归。
- **新增独立的门诊包装换算 SQLite 表与发药前向迁移**：本仓门诊目录配置已统一由 `outpatient_catalog.config_json` 与 `prescription_item.medication_snapshot_json` 承载且存在冻结快照机制，新增物理表只会增加迁移与跨表一致性维护成本而无额外查询收益。
- **仅在前端把数量标签改写为「盒」而不联动安全校验、计费与扣库**：会导致按盒收费与最小单位扣库严重脱节，且大瓶装（100 片/瓶）与多剂量笔（300 IU/支）无法通过真实药事上限核验。

## Consequences

门诊处方从医生选药、医嘱组套、AI 助手工具、安全上限审方、收费与医保分摊到药房调剂发药全链路统一按真实医院整包装运行；共享药房库存账本与住院拆零摆药保持最小单位一致且零破坏；已开立处方在快照内冻结包装倍率与单价，后续医院目录调价或改包装不会污染历史在途处方的收费与扣库核算。
