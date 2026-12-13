# 存储与事务

本文拥有四类物理存储隔离拓扑、Operational SQLite 表所有权、FHIR 与领域存储、标识符、SQLite 事务、outbox、附件、数据库运维与迁移，以及模型调用账本和浏览器未提交私稿存储边界。门诊推荐批量确认及五张推荐／执行跟踪表已退役，历史迁移和不可变命令回执保留，取舍见[门诊减法与推荐批量确认退役](../decisions/implemented/simplification/2026-12-10-outpatient-subtraction-and-recommendation-retirement.md)。系统总入口见[系统架构](../ARCHITECTURE.md)，两区数据合规见[数据架构与素材边界](../DATA.md)，业务验证要求见[测试策略](../TESTING.md)。

## 数据架构

### 四类物理存储隔离与单库表所有权

ClinMesh 在本地 `.data/` 下以零强制常驻中间件维持四类物理隔离存储（外加只读 Reference SQLite 与 Guideline SQLite，取舍见[数据底座与黄金病例治理决策](../decisions/implemented/architecture/2026-12-01-data-foundation-and-golden-case-governance.md)）：

1. **Operational SQLite（`.data/clinmesh.sqlite`）**：独占 HIS 事务事实、FHIR R5、`Workspace`/`Epoch`、审计与持久 outbox，绝不被批量分析或 ETL 覆写。`live` 的 `pi-durable` 运行时另存独立会话 SQLite；`sandbox` 保留同文件独立连接，内存测试保留共享驱动。全部活跃迁移表与运行时前缀表（如 `pi_*`）在 [table-ownership.ts](../../apps/server/src/kernel/table-ownership.ts) 中登记唯一归属（`kernel` 或唯一业务模块），由 [verify-package-boundaries.ts](../../scripts/verify/verify-package-boundaries.ts) 的 AST SQL 扫描器守卫 100% 覆盖且严禁跨模块直查他人私有表。
2. **Data Catalog SQLite（`.data/clinmesh-catalog.sqlite`）**：由 `@clinmesh/data-foundation/catalog` 维护，保存统一 **Data Catalog**、`clinmesh.asset.v1` **Asset Manifest**、`clinmesh.contract.v1` **Data Contract**、质量校验运行记录、上下游 **Data Lineage** 及作用域绑定（含 `epoch:<workspaceId>:<epoch>` 不可变 **Hospital Configuration Pack** 与参考库版本冻结记录）。
3. **Clinical Lakehouse（`.data/lake/` + DuckLake Parquet，按需可选）**：封装在 L4 可选模块 `lakehouse` 后，基于可选依赖 `@duckdb/node-api` 按需懒加载，承载 Medallion `Silver`/`Gold` 分析宽表与 SQL on FHIR v2（`data/view-definitions/`）视图物化；核心 HIS 启动不强依赖原生扩展，禁用时 `/api/data/v1/lakehouse/*` 返回 `503 MODULE_DISABLED`。
4. **Blob Store（`BlobStorePort`）、加密凭据与装配配置**：默认落盘 `.data/blobs/`，同一接口支持 S3 兼容对象存储（Cloudflare R2、RustFS、MinIO、AWS S3，SigV4 签名），承载 `Bronze` 原始载荷、规范媒体对象、入站死信二进制原文（`inbound-dead-letters/` 前缀，默认 30 天到期清扫）与 `clinmesh.pack.v1` 不可变便携包；本机模块、部署策略与数据包装配状态（`.data/runtime-assembly.json`，含 `lastKnownGood` Safe-Mode Rollback 快照）、服务端独立 AES-256-GCM 加密凭据文件（`.data/server-credentials.enc.json`，权限 `0600`、与业务 SQLite 与装配文件物理隔离、支持 `pnpm credentials:reencrypt` 无损主密钥轮换）与院内接入评估清单（`.data/integration-assessment.json`）均独立持久化于运行数据目录，不污染 operational SQLite。

### FHIR Resource Store

当前使用统一 current/history 表，不按资源类型拆表：

```text
fhir_resource(workspace_id, epoch, resource_type, resource_id, version_id, last_updated, deleted, owner_kind, source_module, content_json, content_hash)
fhir_history(workspace_id, epoch, resource_type, resource_id, version_id, last_updated, deleted, content_json, content_hash)
fhir_sp_string(workspace_id, epoch, resource_type, resource_id, param, normalized, exact)
```

`fhir_resource` 主键为 `(workspace_id, epoch, resource_type, resource_id)`，`fhir_history` 主键追加 `version_id`；`source_module` 列（迁移 `0138_fhir-resource-source-module.sql`，存量历史行默认 `'legacy'`）由应用层 `FhirRepository.forModule()` 不可重绑视图强制守卫资源属主写入边界，禁止跨模块覆盖、伪造属主或非法接管存量行（越权确定返回 `CROSS_MODULE_WRITE_FORBIDDEN`，不引入 SQLite 触发器，详见[可选模块业务解耦与 FHIR 写守卫决策](../decisions/implemented/architecture/2026-12-08-optional-module-decoupling-and-fhir-write-guard.md)）。写时 Search 索引仅有 `fhir_sp_string`，统一承载 Patient `name`/`identifier` 及[FHIR Search 最小实现](fhir-and-commands.md#55-fhir-search-最小实现)登记的本地相对引用参数；每次资源变更在同一事务整组删除旧索引并插入新索引，数据库 CLI `reindex` 可完整重建并验证。运行时不执行任意 FHIRPath，FHIR 授权隔离必须下推 SQL 查询。

### 领域表

患者长期入组与主体采用共用权威 STRICT `patient_pack_binding`，两类记录按工作区／Epoch 隔离且互斥，完整状态、外键和修订合同见[患者长期入组与主体绑定](clinical-decision-support.md#患者长期入组与主体绑定)。新表归 `clinical-evidence`，参与默认 canonicalStateHash 及常规备份恢复，不加入非权威排除集合。

所有租户运行事实表的表结构、主键、唯一键、外键和岗位队列索引均以 `(workspace_id, epoch, ...)` 开头（删除默认 `RESTRICT`）；新增 FHIR-native 辅助索引必须可由权威资源重建，无法重建的事实必须明确成为 domain aggregate，禁止 FHIR JSON 与领域表双向拥有。各领域表边界如下：

- **身份、内核入站可靠性与平台仿真**：Better Auth 账户会话（`verification` 表复用保存 24 小时一次性职工激活码的 SHA-256 哈希，兑换时原子删除）、Workspace Actor（含 4 个已落库系统主体）／Membership、Agent Client／Grant、岗位绑定与当前 session context，以及 `identity` 独占的非权威拉起防重放表 `launch_ticket_jti`（迁移 `0143_launch-ticket-jti.sql`，按 `(issuer, jti)` 原子消费单次拉起票据与选岗令牌并按 `expires_at` 定期清理，归入 `NON_AUTHORITATIVE_STATE_TABLES` 不参与 `canonicalStateHash`，详见[诊间拉起非对称验签与按岗位分流决策](../decisions/implemented/architecture/2026-12-08-clinician-sso-launch-and-asymmetric-ticket-verification.md)）；`pi-durable` 持久会话、上下文调用记录与临床记忆；含不可变 `world_mode` 列（迁移 `0135_workspace-world-mode.sql`）的 Workspace/Epoch、无仿真定义外键依赖的内核 `scenario_epoch_state`（迁移 `0137_drop-scenario-epoch-state-definition-fk.sql` 经表重建去外键并登记入 `rebuildReferences`，使内核零依赖仿真模块）、Scenario Run、跨 Epoch 不可变的 Synthetic Profile/Case/Persona/Investigation Snapshot、私有 Case Truth、Command Receipt/Effect、Audit、Action Trace 与 Outbox；`hospital-catalog` 独占权威表 `hospital_concept_mapping`（迁移 `0139_hospital-concept-mapping.sql`，以 `CHECK` 约束与局部唯一索引守护防自审与唯一生效／待审键）；内核自有的非权威入站运行态表 `inbound_feed_cursor`（6 类异步入站通道的订阅状态、游标令牌、最大序号、最近心跳、缺口范围与补拉状态）、`inbound_dead_letter`（死信元数据、失败分类、脱敏摘要、报文 `payload_sha256`、`payload_blob_ref`、`retain_until` 与处置审计；原始二进制报文仅存放于 `BlobStorePort`，到期清扫删除二进制文件并清空 `payload_blob_ref` 后永久保留元数据与 SHA-256）与 `inbound_status_watermark`（状态流按实体的持久化单调水位，防重启后重放落后状态）、`inbound_processed_message`（迁移 `0144_inbound-processed-message.sql`，按来源与序号/消息标识留存已处理报文 `payload_sha256` 供判重前冲突校验与连续补拉推进；上述 4 张表与 `launch_ticket_jti` 均列于 `NON_AUTHORITATIVE_STATE_TABLES`，详见[内核入站可靠性管线决策](../decisions/implemented/architecture/2026-12-08-kernel-inbound-reliability-and-background-principal.md)）。
- **科室值班与备班**：`identity` 独占权威表 `duty_roster_entry`（迁移 `0155_duty-roster-entry.sql`），按 Workspace/Epoch 保存生效或撤销的科室排班、UTC 毫秒时间窗与设置／撤销主体。两条部分索引分别服务岗位窗口访问与科室生效值班名单／备班查找，记录参与 `canonicalStateHash`；访问与时间边界见[科室值班与备班](security-and-reliability.md#科室值班与备班)。
- **临床证据、外部报告回执与跨期病灶定锚**：`clinical-evidence` 管理外院资料引用表 `patient_document` 及临床证据权威表，新增的 `clinical_reported_fact`（迁移 `0159_clinical-reported-facts.sql`）保存四来源、五主体的不可变自报事实与同患者不分叉取代链，进入 `canonicalStateHash`；`clinical_fact_verification` 接受五主体并保留历史核验和索引，草稿采纳与核验共用命令事务（合同见[患者自报事实与草稿采纳](clinical-decision-support.md#患者自报事实与草稿采纳)）。其余包含专病智能体平台 8 张表（事实核实、4 张专病包、3 张本地摄取与身份隔离）以及 `external_report_receipt` 与 `clinical_finding_link`（迁移 `0142_external-report-receipt-and-finding-link.sql`，均参与 `canonicalStateHash`）。`external_report_receipt` 按 `(workspace_id, epoch, ingestion_channel, source_system, filler_report_no, source_revision)` 判重并维护不可覆盖的 `supersedes_receipt_id` 线性修订链，报告正文经模块作用域 `FhirRepository` 写入 FHIR R5 `DiagnosticReport`、`Observation` 及已注册的 `DocumentReference`（`FHIR_RESOURCE_OWNER_MODULES` 登记 `DocumentReference` 归属 `clinical-evidence` 等临床模块）；无申请单报告仅在 `diagnostic-report-feed` 通道命中部分索引进入孤儿队列。`clinical_finding_link` 保存执业医生本人确认的跨期病灶定锚，通过 `min/max(earlier_observation_id, later_observation_id)` 局部唯一表达式索引保证同对 `Observation` 不论顺序最多一条 `active` 定锚并在改判时同事务将旧行置为 `superseded`，详见[外部报告入账与跨期病灶定锚决策](../decisions/implemented/architecture/2026-12-08-external-report-ingestion-and-finding-link.md)。
- **门诊与文书**：Consultation、append-only Consultation Record、目录、挂号（含 `registration.intake_source` 区分 `registrar` / `direct-intake` / `external-sync` / `return-window`）与门诊 case、分诊、各诊疗草稿、诊断确认分组、检查申请草稿与正式申请、Prescription／外延处方／无需用药／撤回，以及结构化病历草稿、签署预览和修订父链（已签 `Composition`、`Bundle`、`Provenance` 正文由 FHIR store 权威保存；迁移 `0136_drop-legacy-audio-tables.sql` 已回收 `0054..0066` 引入的 9 张旧问诊自动记录表并保留 `consultation_turn` 完整历史）。
- **住院、手术与病案**：Admission、住院证、病区床位与时间段占用、诊断编码快照、长期／临时医嘱与校对／给药关联、出院／召回／清床事件、不可覆盖结算快照；手术申请、两项准备确认、唯一实际实施、`inpatient_surgery_material`、`inpatient_surgery_material_record`（`recording_kind` 区分 `initial` 与 `postoperative-addendum`）、`inpatient_surgery_material_correction`（唯一引用原使用并关联费用／冲正）及耗材预留消耗与 `release_reason`（完全消耗的 replaced 项仍保留关闭选择）；按依据指纹去重的 `inpatient_drg_review_revision`、`inpatient_drg_review`、`inpatient_drg_review_todo`（`task_id` 仅作来源去重标识，不强绑跟进任务）与 `inpatient_drg_review_action`；按 Workspace/Epoch/Patient 持久分配的病案号与 `inpatient_record_revision`、`inpatient_record_review`、`inpatient_record_archive` 三张 append-only 病案表（归档快照独立于活动 Patient 与目录，见[住院与手术流程](inpatient-workflows.md)与[住院闭环模型决策](../decisions/implemented/architecture/2026-10-21-inpatient-closed-loop-model.md)）。
- **跨门诊与住院的检查上下文与外键棘轮**：`clinical_request_context` 归属 `kernel`（由 `ClinicalRequestContextRepository` 统一收口读写），以复合外键严格绑定门诊 case XOR 住院 admission，保证检查申请拥有唯一真实 owner（兼容保留 `case_id` wire 字段，其指向 `outpatient_case` 与 `inpatient_admission` 的 2 条外键作为白名单显式例外保留），全库跨模块外键棘轮白名单已收紧至 **54 条**（详见[仿真解耦与外键白名单收紧至 54 决策](../decisions/implemented/architecture/2026-12-08-simulation-decoupling-clock-endpoint-and-fk-ratchet-54.md)）。
- **库存与发药**：`InventoryLot`、append-only `InventoryMovement` 与 `Dispense`；库存余额归 `InventoryLot`，每次库存移动恰好关联门诊处方或住院实际发药单之一，不实现预占、追溯码、盘点或调拨。

#### 门诊独立检查计费策略

`outpatient_investigation_billing` 以 `(workspace_id, epoch, request_id)` 为主键，复合外键关联原申请、门诊 case 与可空原 `ChargeItem`；`payment_policy` 区分 `prepaid-v1`（启用本地收费且生效策略为 `required` 时冻结开立时不可变 `price_json` 并绑定唯一 `ChargeItem`）、`external-v1`（外部收费把关无本地收费项放行）、`waived-v1`（免收无本地收费项放行）与历史升级兼容的 `legacy-unbilled`（住院不取得门诊计费策略；当 `billing` 关闭或生效策略不为 `required` 时，门诊挂号、处方、独立检查检验与 `orderHospitalService` 均不创建 `ChargeItem`）。检验、放射与病理草稿在本地预付费模式下冻结服务与当前价格并在开立时校验目录版本；首次受理在同一事务同时保存 `released_at` 与 `release_json`（记录放行策略依据或原费用身份、版本、金额及实收／医保覆盖依据），读取边界严格校验 JSON，缺失或不完整记录绝不解释为历史豁免，业务门禁见[检验、检查与报告](examinations-and-reports.md)与[门诊收费门禁策略与直入接诊决策](../decisions/implemented/architecture/2026-12-08-outpatient-payment-gate-policy-and-direct-intake.md)。

#### 门诊收款记录

门诊与住院共用 `PaymentCollection` 交易表（`collection_transaction`、`collection_tender` 与唯一追加确定结果的 `collection_resolution`）及 `RefundLedger` 原款退款表（`refund_transaction`、`refund_tender`、`refund_resolution`），所有金额以整数分保存且拒绝业务 Command 事务外写入：

- **单项与多费用合并收款**：`payment_preview` 保存单项费用预览；`multi_charge_payment_preview` 独立保存同次门诊的多费用冻结预览（绑定 `outpatient_case`、预期版本集合、逐项快照、组合方式、token 摘要与真实期限），旧单项确认路径不能消费合并预览。`outpatient_payment_allocation` 以 `(workspace_id, epoch, payment_id, charge_id)` 为主键关联原交易与同一就诊 Charge Record，合并原款为每项冻结费用写一行且合计等于原款金额；账单历史先按 `(workspace_id, epoch, case_id, created_at, payment_id)` 复合索引按整笔原款分页，再批量读取当前页分配与方式，恢复 Command 仅按单笔原 payment ID 定向查询，事务读取量不随历史增长，见[收费、结算与医保](billing-and-insurance.md)与[门诊多费用合并收款决策](../decisions/implemented/architecture/2026-11-10-outpatient-multi-charge-collection.md)。
- **住院预交金、首次结算与后续财务更正**：住院登记现金预交金、追加预交金、首次结算补收与结算后补收均写入共同交易表，`inpatient_payment_allocation` 绑定原住院、原预览及可空的 `adjustment_id`；成功预交金唯一入账 `inpatient_deposit`，首次补缴反向投影 `inpatient_collection_supplement_refund` 关联新原款分配与原退款；结算后补计／冲减追加于 `inpatient_financial_adjustment`，绝不改写原 `ChargeItem`、首次结算 JSON 或病案归档，见[住院资金与首次结算决策](../decisions/implemented/architecture/2026-10-22-inpatient-funding-and-first-settlement.md)。
- **原款逐分配退款**：`refund_transaction` 通过 `source_kind + source_id`、`basis_id` 与 `owner_kind + owner_id` 绑定原款、退费依据和就诊；`outpatient_refund_preview` 非空绑定原 `collection_transaction` 与指定分配 `charge_id`。`RefundLedger` 按成功退款扣减、按未知退款预占原款各方式余额与该费用分配额度，防止并发超退。

#### 患者医保待遇记录

`insurance_preview` 保存受信岗位摘要、token 摘要、真实期限及冻结费用、目录和年度账户预览。`insurance_event` 保存 Workspace/Epoch、Patient、年度、目标及不可覆盖的待遇快照和有符号影响（`reverses_id` 唯一引用原结算实现逆向撤销），账户余额与门诊／住院年度累计全部由事件计算，不保存第二套可编辑余额。住院结算后医保更正由 `inpatient_insurance_adjustment` 复合外键关联财务调整、原待遇、补偿与替代待遇（每个财务调整最多一条更正链，每个有效待遇最多补偿一次），详见[收费、结算与医保](billing-and-insurance.md)。

#### 模型执行恢复

- **自由问诊回复**：`consultation_reply_attempt` 通过局部唯一索引保证每个医生轮次只有一个 `executing` 尝试，`consultation_reply_intent` 按 Actor／operation／幂等键关联调用者回执；控制阻塞同事务保存 `MODEL_CONTROL_BLOCKED` 与 `model_reply_wait` 恢复输入，启动时将缺少匹配待办的遗留阻塞与崩溃尝试统一转为 `unknown`（仅允许医生显式发起新补答），读取时已保存患者回答始终优先于尝试状态。
- **通用模型步骤**：`model_task_step`／`model_task_wait` 以 `(workspace_id, epoch, ...)` 复合键隔离保存完整输入指纹、每次外部派发前短事务原子预占的单元／额外次数、结构化输出安全分类 `invalid_code` 与控制拒绝码 `blocked_code`。派发后崩溃窗口保留占用并落为未知，禁止自动重发；人工继续意图仅为一个未知、失败或 `MODEL_RETRY_DISABLED` 单元持久保存单次 `resume_available` 授权并在准入事务内与请求预占原子消费，不重置预算。动态额度拒绝在进程内缓存最多 4096 项政策快照（配置缺失以 `runtime-restart` 区分，重启前不因周期轮询唤醒），政策变更、核对结算或淘汰重启后安全重评；`model_host_wait` 仅保存已验证 Host 任务 claims 与 1 秒心跳租约供状态观测。详见[临床决策支持与质控](clinical-decision-support.md)与[模型请求控制与恢复决策](../decisions/implemented/architecture/2026-10-21-model-request-control-recovery.md)。

### FHIR 投影

`domain-projection` 包含 `AuditEvent`、`InventoryItem`、`ImagingStudy`、`Procedure` 和 `CarePlan` 等资源。`CarePlan` 以计划编号关联 `longitudinal-care` 的 `care_plan` 与不可变的 `care_plan_revision`；到期随访任务落盘于同属 `longitudinal-care` 的权威 `STRICT` 表 `care_work_item`（纳入 `canonicalStateHash` 与备份恢复校验，由表级 `CHECK` 与局部唯一索引守卫面对面禁自动完成、未交付无回复截止及同患者同目标决定单冲突）。投影使用稳定 logical id 关联领域事实，与领域写入、Search 索引、历史版本在同一 SQLite 事务原子提交。投影失败则整笔 Command 回滚，HTTP FHIR generic 写请求一律拒绝。

<a id="94-标识符"></a>

### 标识符

- 在线新建的 FHIR logical id 使用 UUIDv7 文本；确定性 scenario fixture 使用预分配 ID 或 `scenario version/seed + logical key` 派生的 UUIDv5，对外只暴露 FHIR logical id。
- 患者号、门诊号、住院号、病案号存于对应主体的业务列或 `Identifier`（含稳定 `system` URI、用途与分配机构），不充当数据库主键，禁止改写历史 ID。

#### 门诊号发行状态

门诊号平时为 `CM-OP-YYYYMMDD-流水号`，离线灾备接管后的新号为 `CM-OP-R<完整小写恢复代次UUID>-YYYYMMDD-流水号`（流水至少六位，超六位自然增长），在普通挂号、直入接诊及合成病例开始／Epoch 重放的同一 Command 写事务内分配并提交（同键重放不再发行）。`registration_number_counter(visit_date, high_water)` 跨全部 Workspace/Epoch 保存全库按日已提交高水位，业务删除与 Epoch reset 不清理它；单例 `registration_number_authority` 保存权威 ID、`active`/`retired` 状态、全量计数器规范化 SHA-256 摘要及可空 `recovery_generation`。灾备代次等于当前权威 ID，与 kernel 全库级 `registration_authority_takeover_log` 双向核验；当前权威必须是完整接管日志链的唯一终点，已被后续接管的历史权威、回退为无代次、断链、分叉或循环均拒绝发号，链关系不依赖执行时间或日志排序。日志默认参与 canonical 且无身份层或失联旧权威外键；标记、日志、计数损坏、已退休权威或安全整数容量耗尽均拒绝发号，绝不回退无代次格式或从业务行猜测重建。代次跨日、重启及常规恢复保留，再次灾备换新代次，历史号码与幂等回执原样返回。API/FHIR、检索和展示复制完整传递号码。历史库初次发号迁移仍须先校验完整审计链、初始 `AuditEvent` 投影与全部历史 Encounter 号码，证据不足返回 `REGISTRATION_NUMBER_HISTORY_UNVERIFIED` 并回滚，见[门诊号发行完整性决策](../decisions/implemented/architecture/2026-10-20-registration-numbering-integrity.md)与[灾备接管决策](../decisions/implemented/architecture/2026-12-10-registration-authority-disaster-takeover.md)。

### SQLite 类型规则

`clinical-evidence` 拥有工作区级 `disease_pack_version`，不带 Epoch 列，采用 STRICT、复合主键/外键与禁止更新/删除的触发器，参与默认权威状态哈希。版本中的内容寻址文件与数据库共同组成持久状态，恢复必须核验实际字节，不能仅恢复行；发布与备份合同见[专病包制品安装与备份](../guides/deployment.md#专病包制品安装与备份)。

- 主键：`TEXT` UUIDv7（fixture 可用 UUIDv5）；UTC 时间：`TEXT` ISO 8601（显示层转 `Asia/Shanghai`），虚拟业务时间与真实提交时间分列。
- 布尔：`INTEGER CHECK(value IN (0,1))`；枚举：`TEXT CHECK(...)` 或术语外键；人民币金额：整数分 `INTEGER`（高精度医保与模型计价使用定点安全整数）；数量：基准单位定点整数，禁止浮点累加余额。
- JSON：`TEXT CHECK(json_valid(...))`，只用于 FHIR 正文、冻结快照和不可检索文档；集合关系使用关联表；所有运行事实表使用 `(workspace_id, epoch, ...)` 复合主键与复合外键。

<a id="96-sqlite-事务"></a>

### SQLite 事务

SQLite 连接启用 `foreign_keys`、WAL 和 5 秒有界 `busy_timeout`。主业务 HIS 命令保持单进程同步短事务写入；`pi-durable` 在文件库中使用独立连接，`live` 经可信世界校验后打开独立会话文件，`sandbox` 连接同一主库；适配器仍在同步短提交中落盘，不跨 `await` 持写锁，并由会话服务拥有关闭责任。`live` 的两个实际连接均显式设置并读回 `synchronous=FULL`、`wal_autocheckpoint=1000`、`journal_size_limit=67108864`。日志保留值只约束 checkpoint 后保留量，长读者阻塞时 WAL 可以继续增长，不构成硬磁盘配额。服务端配置禁止内存主库与会话库，纯内存单元测试维持共享驱动。拆分与恢复取舍见 [live 会话存储决策](../decisions/implemented/architecture/2026-12-10-live-session-store-and-paired-recovery.md)，适配器事务语义见 [`pi-durable` SQLite 隔离决策](../decisions/implemented/architecture/2026-11-30-pi-durable-sqlite-isolation-and-recovery.md)。每个同步业务 Command 预算小于 1 秒，禁止在事务内等待浏览器或发起网络调用：

1. 认证、Workspace 与权限检查。
2. 网络 schema 与业务规则校验。
3. 初查 idempotency receipt。
4. 开启 `BEGIN IMMEDIATE` 取得写锁，重读 active Epoch、receipt、资源版本与所有并发敏感依赖。
5. 应用服务校验依赖并生成确定性 Effect。
6. 通过复合外键、唯一／检查约束、expected-version 条件更新和库存 `quantity_on_hand >= delta` 下限保护不变量。
7. 同事务原子写入当前资源、历史、Search 索引、领域事实、outbox、Audit Event、Action Trace 和 receipt。
8. 提交后在事务外唤醒 dispatcher（CommandExecutor 不叠加应用层事务重试，外部结果未知必须走对账恢复）。

`CommandExecutor` 在受管外层写事务中以保存点执行嵌套命令，组内步骤共享提交边界。`beforeCommit` 在提交前核验执行权，栅栏失败则回滚；提交后回调由外层收集，仅在最外层提交成功后执行。内部恢复查询按原执行身份与幂等键核验回执，未命中不抛错，不改变公开回执查询的 404 语义。

[签批预演](clinical-workflows.md#预演与执行)仅对目录标记可预演的内部操作使用静默模式：从主库读事务取得包含 WAL 已提交页的一致内存副本，释放读事务后在副本的单个写事务内逐组使用保存点，无条件回滚外层事务并关闭副本，不留业务记录、回执、审计与轨迹，不执行提交后回调或唤醒 Outbox。发布与签批冻结分别在主库写事务中复核连接级写入序号，取舍见[隔离副本预演决策](../decisions/implemented/architecture/2026-12-12-isolated-changeset-preview.md)。正式执行的委托会话与委托人标识随回执和审计留痕，委托字段为空时保持原审计哈希。

静默预演中的内置证据源账本、就诊映射与词表读取可在同一连接写入版本内复用。缓存仅属于最外层托管预演作用域，以 `total_changes()` 区分写入版本，托管保存点回滚时清空，作用域结束释放；数据在存储和命中返回时复制。前组或前项写入后，下一次读取重新构建当前事实，不跨预演保留患者快照。内置证据源预演的适应症规则先保守匹配全部已加载声明，存在潜在匹配时仍执行完整事实与激活检查，外部证据源维持原完整路径，取舍与验证见[预演事务只读快照决策](../decisions/implemented/architecture/2026-12-10-preview-transaction-read-memoization.md)。

内置证据源的本地 FHIR 历史投影单独按连接上的资源类型写入序号失效，所有模块视图都须经 `FhirRepository` 的统一写入口更新。投影不包含其他表派生的关联判断；完整账本仍按事务当前状态重算。保存点回滚同时清空两层快照。

<a id="97-outbox"></a>

### Outbox

```text
queued -> claimed -> completed
                  -> failed -> claimed
                  -> ambiguous
queued/claimed    -> abandoned
```

每个 `outbox_event` 携带 event ID、Workspace/Epoch、Scenario Run、kind、dedup key、correlation ID、attempt、next attempt、`lease_owner/lease_version/leased_until` 和 payload hash。模型控制拒绝使用独立的 `model-blocked` 完成语义将事件置为关联 `model_task_wait` 的等待态并归还调度 attempt，不消耗技术重试机会；已派发结果未知保持 `ambiguous`，不随控制恢复重领。14 类医技后台处理器由 `diagnostics` 自主注册、`pharmacy.ready` 由 `pharmacy` 自主注册（关闭 `case-simulation` 时照常消费）；同时每类已登记 Outbox 事件强制声明缺消费方策略（`'route-to-external-port'` 转发至外部注入处理器或无处理器时转确认忽略，`'ack-and-audit-ignored'` 直接完成并追加 `audit_log` 审计链），确保下游业务模块关闭时零事件积压、零重试循环且 `audit_head` 哈希链连续完整。dispatcher 在外部调用前持久化 lease，提交结果前重验 active Epoch，采用 at-least-once 投递加幂等 consumer（检查报告按申请关联去重，支付仅在未决资金全部收敛且净应收完全覆盖时放行下游），崩溃后由过期 lease 回收。

<a id="98-文书与附件边界"></a>

### 文书与附件边界

已签署临床文书 `Bundle`、`Composition`、`Provenance` 作为结构化 FHIR JSON 存入 current/history store，修订创建新 logical resource 并声明 `replaces`，唯一根约束阻止分叉。首期不提供 Binary、PDF、扫描件等附件存储；放射与病理像素保存在数据库外的本地素材目录，经只读阅片边界按检查标识访问，绝不进入 SQLite、FHIR 正文、日志或模型输入，见[影像素材与病例影像准备](simulation.md#107-影像素材与病例影像准备)。

<a id="99-数据库迁移边界"></a>

### 数据库迁移与运维

Drizzle schema 与迁移以真实 file-backed SQLite 为唯一目标（未来引入 PostgreSQL、D1 或 Supabase 须新建真实 Repository adapter、双端合同测试与显式数据迁移，不维护虚假方言兼容层）。已应用迁移按完整文件名与 LF 归一化校验和识别；岗位枚举或类别 CHECK 扩展在单次迁移事务周边保真重建表，并在提交前验证全量 `foreign_key_check`。

<a id="database-operations"></a>
<a id="共享收款的一次性开发切换"></a>

#### 数据库运维与备份恢复

Server 启动只校验当前 operational SQLite 的 schema 版本与完整性，不隐式执行迁移；开发入口通过 `db:prepare` 显式迁移并幂等 seed（生产升级步骤见[部署指南](../guides/deployment.md#生产构建与-nodejs-直跑)）：

```sh
pnpm --filter @clinmesh/server db:migrate
pnpm --filter @clinmesh/server db:verify
pnpm --filter @clinmesh/server db:reindex
pnpm --filter @clinmesh/server db:backup --output ./.data/clinmesh-backup.sqlite
pnpm --filter @clinmesh/server db:restore --authority-database ./.data/clinmesh.sqlite --backup ./.data/clinmesh-backup.sqlite --destination ./.data/clinmesh-restored.sqlite
pnpm --filter @clinmesh/server live:init --database "$PWD/.data/clinmesh-live.sqlite" --admin-email admin@hosp.example --admin-name "管理员"
pnpm credentials:reencrypt -- --file "$PWD/.data/server-credentials.enc.json"
```

- **备份与校验**：`sandbox` 的 `db:backup` 使用 SQLite 在线备份 API 生成单文件；`live` 生成备份集目录，依次快照会话库与主库，分别验证后最后发布严格版本化清单。清单绑定备份集编号、世界、工作区、发号权威与会话库身份、受限相对文件名、两文件 SHA-256、主库迁移版本和全状态哈希、会话 schema。固定顺序不代表跨库同一事务时点；缺件、混用、路径异常、未知字段或校验失败均拒绝恢复。主库 canonical 不包含会话内容，会话文件必须独立核验。禁止连接活跃时直接复制 `.sqlite` 主文件。非空库运行 `db:migrate` 前自动按世界保存备份，未完成拆分的 live 库须先离线转换。
- **受控恢复与门诊号高水位合并**：`db:restore` 不覆盖现有路径，要求停止旧库 Server 并显式传入最新权威库 `--authority-database`；`live` 只接受完整备份集，拒绝两份来源旁未登记的 WAL/SHM；先将清单中的基础文件独占复制到隔离 staging，核对副本 SHA-256，之后仅从副本生成与验证候补。两个候补均验证通过后才转移权威：主库合并前全哈希等于清单，逐日发号计数取最大值，合并后排除且仅排除两张发号表的封闭投影保持一致，计数未变化时全哈希亦相同。默认 canonical 排除集合不变。旧权威一旦退休不会因后续失败而重启用。恢复最后独占发布完成标记；第二文件或标记失败留下的半套不可启动，错误保留候补位置供离线核验。无现役权威时返回 `RESTORE_AUTHORITY_TAKEOVER_REQUIRED`；身份失配、损坏或退休的可达权威均拒绝恢复。
- **显式灾备接管**：仅完整 live 成套备份可使用 `--takeover disaster-recovery`，要求非空理由、执行者与人工隔离封存／唯一接管声明，缺声明返回 `RESTORE_ISOLATION_CONFIRMATION_REQUIRED`。可达权威不得走失联分支。候补在改变权威前通过文件、schema、身份、完整性、外键与全 canonical 校验；在事务中生成未被来源权威或历史日志使用的新 UUID，同时更新恢复代次、逐日计数摘要与接管日志，从最早计数日至接管日补零并保留未来计数。接管后仅排除两张发号表和接管日志的三表封闭投影与已验证来源同口径一致；清单原两表投影不代替此校验，默认 canonical 排除不变。同步主库配对、会话版本化身份与最终标记后成套发布，后全哈希与重绑定会话校验信息输出外部 JSON 报告。接管开始后失败返回 `RESTORE_AUTHORITY_TAKEOVER_FAILED` 并保留候补，禁止半发布启动与覆盖重试。物理隔离、封存及唯一实例是人工运维前提，CLI 只验证记录必填，步骤归[部署指南](../guides/deployment.md#live-灾备权威接管)。
- **恢复前会话核查**：主库执行中变更与免审批提议先完成恢复；会话服务在 Storage 层提前隔离全部旧任务，按版本化证据核验复合引用、基础绑定和未决收集意图，通过后才重新装载该会话及子任务。核查状态与引用标识保存在会话库既有版本化文档中，变更、组、提议及原回执仍由主库 owning 模块维护；对象终态与修订变化不作为丢失条件。旧元数据缺完整性证据或原回执无法证明完整时持久隔离，不重发命令。状态、授权及入口合同见[Agent 接入](agent-integration.md#内置临床助手运行时pi-durable)。
- **会话存储边界与转换**：独立文件只含上游维护的九张运行时表及索引、schema 和 ID 状态；身份登录 `session`、模型用量、变更、提议与命令回执留主库。`session-split --confirm writers-stopped` 是离线运维入口，完整复制校验后才发布配对标记并在主库事务中退役旧表；失败保留来源、不双写、不自动回退。已有运行时表或拆分标记的 live 库缺件时不得新建空会话库。主库与会话库的路径、符号链接和硬链接别名均不得相同。配置、命令和故障处置见[部署指南](../guides/deployment.md#live-会话库与常规恢复)。
- **独立指南全文库（schema v3）**：`.data/clinmesh-guidelines.sqlite` 独立于业务库与 Reference 库，将来源元数据、`derivedFromSourceId` 派生链及 `guideline_source_restriction` 维护限制与按原件 SHA-256 及完整定位去重的共享正文分开保存；撤回、替代与用途收紧优先于固定包且沿派生链向下传播，单实例最多 64 条检索缓存通过 SQLite `data_version` 与 `total_changes()` 即时失效。安装、升级与回滚备份见[部署指南](../guides/deployment.md#免费指南全文同步)、[临床决策支持与质控](clinical-decision-support.md)及[免费指南全文库决策](../decisions/implemented/architecture/2026-10-16-free-guideline-corpus.md)。

<a id="910-模型调用账本"></a>

### 模型调用账本

`model_usage_attempt` 按 Workspace 跨 Epoch 持久保存 Server 直接 Provider、内置临床助手（`clinician_assistant`、`clinician_assistant_compaction`、`clinician_assistant_side_chat`）、Provider 连通性探测（`provider_connection_test`）、后台自动化功能（`previsit_intake`、`followup_agent`、`clinical_digest`、`background_draft`、`external_document_extraction`）以及 BYOK 经 `ClinMeshProviderRegistry`（`ModelUsageMeterPort`）发出的逐次尝试（共 26 项功能标签），统一受部署／工作区／功能三级 `ModelUsageControl` 配额、功能并发上限与后台占比保护约束。每次实际生成、格式纠错（`format-repair`）和限流重发（`rate-limit-retry`）在网络派发前，于同一短事务内原子创建 UUID 尝试、经部分索引 `model_usage_attempt_in_flight_feature` 核验功能级在途并发数、校验任务包络并写入 `model_usage_request_reservation`／`model_usage_dimension_reservation` 三级预占，账本写入失败立即停止请求。记录仅保存任务、阶段、多来源关联、请求／实际模型、推理策略、可知输出上限、UTC 时间、结果、服务商请求 ID 与归一化 Token 元数据（缓存计入输入子集、推理计入输出子集，`raw` 保留原始分项，未知记 `null`、缺价记 `price-not-configured`，禁存提示词、临床或模型正文与凭证；日期趋势按 `Asia/Shanghai` 汇总）。

已保存成功、失败或取消终态不可改写，迟到可信用量只补齐未知计数与费用，矛盾报告整体忽略。

`model_usage_control`（`STRICT`）与 `model_usage_dimension` 保存部署（`deployment`）、工作区（`workspace`）与按需创建的功能级（`feature`，按 `(workspace_id, feature)` 唯一约束）三级开关、自动重试、请求／Token／人民币上限、功能级优先级（`interactive` / `background`，其中 5 项后台功能默认 `background`，其余默认 `interactive`）与并发上限（`concurrency_limit`），以及部署与工作区级的后台占比上限（`background_share_percent`，默认 `50`，整数 `0..100`；`routine` 后台调用按未截零的预占后总占用裁决，超过 `floor(limit * background_share_percent / 100)` 即返回 `MODEL_BACKGROUND_SHARE_LIMIT`，`urgent` 与 `interactive` 不受占比限制）；`model_usage_control_rejection`（`STRICT`）同步记录触发拒绝的 `scope`（含 `feature`）、`feature` 标签与 `dimension`（含 `concurrency`）。任一维度首次设为有限时建立跨重启与 Epoch reset 存续的独立累计起点。`priceSnapshot` 按派发前 `Provider + requestedModel` 冻结单价与汇率版本，金额以百万分之一货币单位的安全整数精确运算（预占向上取整，结算四舍五入且人民币只舍入一次）。`reservationBoundary` 核验可信总量与金额上界：确认未派发（如 bridge SDK 预检拒绝）整体释放；已派发或无法证明未派发的取消、超时、断流与进程退出保留未知维度占用。结果仍未知时后续证据按新旧有效计量差额原子调整（重新不可核算时扣回旧结算量并恢复未知预占）。管理员 `reconcile`／`reprice` 作为独立 `corrections` 修订经共享 Command 同事务写审计、回执与额度结算，不覆盖原始 `usage`/`priceSnapshot`（缺汇率补算沿用原单价只补新汇率；派发未知的已结束请求在两项有效消费均已知时允许提交空数值核对修订将请求预占保守转为一次已用请求）。配置与查询授权见[部署指南](../guides/deployment.md#模型用量)、[模型用量查询](security-and-reliability.md#模型用量查询)、[三级模型请求准入与恢复决策](../decisions/implemented/architecture/2026-10-21-model-request-control-recovery.md)及[模型用量记账与控制决策](../decisions/implemented/architecture/2026-10-21-model-usage-accounting-control.md)。

#### 明细保留与长期汇总

`model_usage_retention` 按 Workspace 保存明细保留天数（默认 `90` 天，按真实 UTC `started_at` 满 24 小时计算，`null` 为永久），在启动、每小时、工作区查询及保存设置时触发清理。仍在途、派发未知且未完成消费核对、实际 Token 未知或任一维度仍有 `reserved` 预占的记录强制保留，不因超期提前过期。同一 SQLite 事务先将到期可结算明细按 `Asia/Shanghai` 日期、Workspace、Epoch、病例、任务、阶段、功能、请求／实际模型和结果归并入 `model_usage_daily`（保留请求数、已知输入／输出下界、分项缺失数、未知计数、已知人民币微单位及缺价数，不修改控制层累计起点与余额），再删除逐次明细与已结算预占；带核对／补算修订的到期记录另将最小 `status/dispatch/usage/cost/priceSnapshot/corrections` 证据留存于 `model_usage_correction_audit` 并将原 Command 回执明细替换为过期标记，已清理明细不可恢复。

## 患者原件

迁移 `0178_patient-document.sql` 为 `clinical-evidence` 登记对象编号、SHA-256、类型、字节数、会话与挂号归属、版本、补件关系和到期时间。SQLite、命令、模型与日志均不接收文件正文、文件名或入口明文。`DocumentReference` 仅以 `urn:uuid` 引用私有对象。

部署策略 `patientDocuments` 通过 `admin.deployment-policy.update` 整组更新。默认 `fileBytes` 为 8 MiB，`sessionBytes` 为 32 MiB，`retentionDays` 为 30 天。单件上限可设至 20 MiB，会话上限可设至 400 MiB。保留期为 1 至 3650 天，按上传时策略和服务器自然时间计算。到期即停读，启动时和每分钟清理过期对象，未登记对象保留五分钟供事务完成。历史及累计配额不随对象清理而删除。

回收任务逐个查询和删除对象。单件失败时继续处理其余对象，记录本轮失败总数，下一轮重新检查遗留对象。

私有对象存储使用服务账户主目录下的 `.clinmesh/patient-originals`，以数据库绝对路径摘要隔离。临时库使用临时目录内的 `patient-originals`。目录不对外静态发布。数据库备份不含原件，恢复时须另行恢复对应的私有目录，数据库路径变化时须匹配新的目录摘要。缺失或摘要不符时原件接口拒绝返回内容。

## 浏览器未提交私稿

门诊首批接诊草稿与住院医生的开立、停嘱、检查及出院草稿保存在服务端待签批变更，刷新、跨日与退出登录保留未关闭变更。旧门诊私稿由门诊 owner 一次性只读检测并迁入；旧住院私稿按账号、完整 Actor、患者及住院范围只读检测，未知原尝试先恢复原回执后再迁入或丢弃。保存失败的内存输入意图与修订核对遵循[前端状态所有权](frontend-architecture.md#状态所有权)。

其余门诊与住院集中办理窗口的未提交私稿、勾选集合和待恢复写意图保存在经结构校验的 `sessionStorage`，按账号、完整 Actor 上下文（含 Workspace/Epoch 与岗位）、Patient、本次就诊（Encounter 或 Admission）及具体动作子域严格隔离；关闭弹窗、切换页签／患者或刷新后可恢复，存储读取失败或写入被拒时原位报错并阻止提交新写请求，批量原子性与 `command-receipts` 恢复流程见[连续办理私稿与逐项原回执恢复](clinical-workflows.md#连续办理私稿与逐项原回执恢复)及[连续办理私稿决策](../decisions/implemented/architecture/2026-11-10-clinical-batch-draft-and-receipt-recovery.md)。

门诊与住院检查取消／重试在离开患者或就诊上下文后清空勾选，原未知写意图及逐项结果继续保留；住院取消勾选或清空选择时释放对应选择快照与容量，逐项结果及原回执另行保留，存在未决尝试时继续阻止修改清单；其他集中办理窗口的未发送私稿恢复规则不变。退出登录先将私稿命名空间标为不含临床正文的待清理状态（存储完全拒绝访问时以内存标记阻断），裁剪或删除全部未提交私稿并移除标记后才解除读取阻断，防止已退出会话的未发送输入在重新登录后恢复；同时完整保留已发送未决写意图的 scope、命令、幂等键、原行与住院药房同库存批次先前成功证明供原回执核对（报告显示资格与批量共用原因不随记录恢复，无法验证的损坏记录保留原文并阻止读取以免误删原意图），详见[住院命令意图与私稿清理恢复决策](../decisions/implemented/bug-fix/2026-10-20-inpatient-command-intent-recovery.md)。既有住院医嘱与检查开立原尝试在共享写入层收到成功响应或查得原成功回执时持久结算，旧稿迁入与全局恢复不依赖原弹窗挂载。
