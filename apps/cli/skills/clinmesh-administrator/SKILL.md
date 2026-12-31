---
name: clinmesh-administrator
description: ClinMesh administrator CLI workflows for laboratory publication, hospital concept mapping proposals and review, hospital integration assessment checklists and guarded read-only endpoint probes, staff account creation and activation, duty and backup roster administration, fixed PCI patient preparation, and specialist Authored Case Pack preparation. Use for Laboratory Service configuration, terminology mapping queues and review, pre-pilot integration assessment and read-only probing, workspace staff onboarding, source or panel filtering, publication status, retries, job inspection, and preparing the fixed synthetic PCI patient or 5-case cardiorenal Authored Case Pack with active Personas; use scenario-data workflows for dynamic synthetic patient generation.
---

# ClinMesh Administrator

Read [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md) first. Work only with synthetic ClinMesh data and the configured local Reference Release.

ClinMesh automatically enables every active laboratory-cn panel and test at startup. Ordinary clinical use requires no selection or publication step. The default Reference Release excludes the standalone LOINC Dataset; LOINC publication is available only with an explicitly configured Reference Release and source filter. The Reference catalog and the hospital's published Laboratory Services have different identities. Search candidates through the administrator operation, optionally filtering with `--source-dataset laboratory-cn` or `--source-dataset loinc-zh-cn` and `--panel-only`. Candidate output owns the Dataset Release, member count, specimen, adult applicability, and reference-source summary. For explicit configuration changes, publish only selected `conceptId` values with their current candidate versions. A publication batch contains at most 50 roots and may atomically add dependency-only panel members. Do not submit a global Reference Concept ID to a doctor Laboratory Request.

```bash
clinmesh admin laboratory-services candidates search
clinmesh admin laboratory-services candidates search --source-dataset laboratory-cn --panel-only
clinmesh admin laboratory-services publish --input @publication.json --idempotency-key <key>
clinmesh admin laboratory-services job get --job-id <job-id>
clinmesh reference releases list
clinmesh reference offline-inventories list --page 1 --page-size 20
```

Publication completion requires a `succeeded` job and `published` candidate state. `queued` and `running` jobs remain in progress. `admin.laboratory-services.publish` is classified as `risk: 'high-risk-write'` in `hisOperationCatalog` (human CLI requires `--yes`; direct Agent CLI writes require an explicit `evaluation` Capability Grant in `sandbox` without `--yes` — before issuing business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`, matching the server gateway where `assist` Grants reject issuance or allowlisted writes with `403 OPERATION_IDENTITY_NOT_ALLOWED`, ungranted calls reject with `403 OPERATION_NOT_ALLOWED`, and `evaluation` tokens are invalidated in `live` with `401 AGENT_TOKEN_INVALID`; built-in Clinician Assistant parks for explicit operator approval, and optional code execution is disabled by default and restricted to read-only `mode: 'query'` operations when enabled by an administrator), whereas `admin.pci-case.prepare` and `admin.authored-case-pack.prepare` remain idempotent `risk: 'write'` preparation commands (`identities: ['human']`, `worlds: ['sandbox']` — direct Agent CLI execution likewise requires a `sandbox` `evaluation` Grant, and `live` rejects `sandbox`-only operations locally at exit code `3` and at the server gateway with `403 OPERATION_WORLD_NOT_ALLOWED`). On `failed`, read the structured error and current candidate version before forming a new intent; a retry uses a new idempotency key and the returned version. `laboratory-cn` panels and tests use their frozen Dataset definition without a Catalog Enrichment provider and default routine labs to Class A (`priorSelfPayBps: 0`) and specialty biomarkers to Class B (`priorSelfPayBps: 1000`); each entry in `admin.laboratory-services.publish` accepts an optional `insuranceCoverage` override (`{ included, priorSelfPayBps }`). LOINC candidates still require valid Catalog Enrichment before they become doctor-visible.

Reference Candidate files are operator-supplied local inputs. This workflow does not upload, publish, or expose those artifacts.

固定 PCI 作者来源通过独立受控入口准备。它建立可审计的 `clinmesh-authored` Profile、私有 Case Truth 和版本化合成 Persona，并在同一事务选用首个修订；首次返回 `brief-ready`、`activeBriefRevision=1`、病例 `revision=2`，可直接交给登记员，无需手填九字段或另选修订。Persona 的 `model` 为 `clinmesh-authored-template`，准备不调用模型、不登记门诊或入院、不产生诊疗或费用。目录、库存仍由 `inpatient prepare-pci-data` 单独准备。

```bash
clinmesh admin pci-case prepare --expected-epoch <epoch> --idempotency-key <key>
clinmesh command receipt get --operation-id admin.pci-case.prepare --idempotency-key <key>
```

取得准备回执后核对病例状态和当前修订，再交给登记员。重复准备保留已有人工修订、当前选用及消费绑定；历史待准备病例已有未选修订时选用最新已有修订，仅无 Persona 时建立模板。已开始病例继续原就诊，不能再次消费。需调整自述时使用原档案编辑与选择入口。

`PCI_SOURCE_EPOCH_CONFLICT` 时刷新受信上下文后核对意图；传输失败保留原键先查询回执，未找到时才用原键和原输入恢复。准备入口只接受固定来源意图，禁止上传 Bundle 或编造临床事实替代准备。

准备返回 `409 PCI_SOURCE_PERSONA_RUNNING` 时，等待原档案生成任务全部结束，再用原输入和幂等键恢复准备，取得当前病例修订后交接。历史未选用病例仅有排队任务时，准备会原子终止这些旧任务并将其标为 `failed / PERSONA_JOB_SUPERSEDED`，避免准备后重新调用模型或改变修订；已有有效选用病例的显式生成任务继续原流程，仍有排队或运行中任务时等待完成再准备。已消费病例保持原绑定。

保留患者库重置会按原病例及选用修订把已开始的直接住院重放到默认病区待接诊。清空患者库后重新准备将返回新的 Profile 修订和 Case 身份，并自动完成该新病例的固定 Persona 选用；读取本次返回值再交给登记员。旧轮次病例与审计保持不变，详细边界见[仿真合同](../../../../docs/architecture/simulation.md#103-场景定义)。

五例心血管与慢病专病合成病例包（`Authored Case Pack`）使用同一受控边界查询与幂等准备。`authored-case-pack get` 只读返回病例包版本、就绪计数、每例推荐入口（`outpatient` 或 `inpatient`）及当前 `Synthetic Case Instance` 状态，不暴露 `Case Truth`；`authored-case-pack prepare` 在单事务内幂等建立或恢复 5 例 `Synthetic Patient Profile`、分阶段 `Case Truth` 与 `clinmesh-authored-template` 患者档案并自动选用，零模型调用、不启动就诊或产生诊疗费用。

```bash
clinmesh admin authored-case-pack get
clinmesh admin authored-case-pack prepare --expected-epoch <epoch> --idempotency-key <key>
clinmesh command receipt get --operation-id admin.authored-case-pack.prepare --idempotency-key <key>
```

传输结果未知时保留原键与原输入先查询 `admin.authored-case-pack.prepare` 回执。`AUTHORED_CASE_PACK_EPOCH_CONFLICT` 表示受信上下文的 `epoch` 已变化，刷新上下文核对当前轮次后再决定新意图；`AUTHORED_CASE_PACK_PERSONA_RUNNING`（409）表示仍有运行中或已选修订病例的排队生成任务，待原任务全部结束后沿原键与原输入恢复；历史未选用病例仅有排队任务时，准备会原子终止这些旧任务并记为 `failed / PERSONA_JOB_SUPERSEDED`，已人工修订或已消费病例保持原选用与绑定。

在 `full-hospital` 空白病区演练住院每日照料与健康监测时，可通过受控入口 `admin.inpatient-monitoring-demo.prepare`（`POST /api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare`）一次性经真实业务命令与虚拟时钟准备 3 床梯度在院病例（1床周秀兰 FFR 阴性待同台决策与心率偏缓、2床赵德明 7 天连续演变高危 MEWS 4 伴少尿与正平衡、3床林建国术后平稳恢复），全程零外部模型调用、严格命中专病病例包 `Case Truth`；该操作仅允许在空白病区执行（若当前数据世代已有在院/已登记住院记录返回 `409 INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY`，`m1-outpatient` 下返回 `403 DEMO_PROFILE_CAPABILITY_DISABLED`），并占用默认病区全部 3 张床位。

```bash
clinmesh admin inpatient-monitoring-demo prepare --expected-epoch <epoch> --idempotency-key <key>
clinmesh command receipt get --operation-id admin.inpatient-monitoring-demo.prepare --idempotency-key <key>
```

本院跨系统辅检来源（例如第二套 LIS 或院内本地检验批次）通过统一平台入口 `local-ingestion.batch.ingest`（`POST /api/his/v1/local-ingestion/batches`）批量接入，并强制执行批次完整性与跨系统认人隔离门槛。该命令在 `hisOperationCatalog` 中为 `risk: 'high-risk-write'`、`identities: ['human']`、`worlds: ['sandbox', 'live']`（human mode CLI 须显式传 `--yes`；Agent mode CLI 仅限 `sandbox` 下的 `evaluation` 授权直接写入且不传 `--yes`）。

```bash
clinmesh local-ingestion batch ingest --input @local-ingestion-batch.json --idempotency-key <key>
clinmesh command receipt get --operation-id local-ingestion.batch.ingest --idempotency-key <key>
```

批量接入后的认人隔离区审阅与人工并档入口位于 [登记工作流](../clinmesh-registration/SKILL.md#本院跨系统患者认人隔离区)，管理员与登记员均可在核对出生日期与身份证件后确认合并或拒绝为不同患者；未达完整批次或仍待审阅的记录不会进入临床事实台账、Agent 摘要或评分计算。

## 院内术语映射与审核工作流（`catalog concept-mappings`）

医院本地编码到标准概念的映射通过 `hospital_concept_mapping` 表与 5 项目录操作治理：

- `catalog.concept-mappings.list`（`mode: 'query'`、`risk: 'read'`、`GET /api/his/v1/catalogs/concept-mappings`）：查询映射列表与待审队列（支持 `--review-queue-only`、`--review-status`、`--domain`、`--source-kind`、`--as-of` 按判断日期回看历史资格）。
- `catalog.concept-mappings.propose`（`mode: 'propose'`、`risk: 'write'`、`identities: ['agent', 'human']`、`worlds: ['sandbox', 'live']`、`POST /api/his/v1/catalogs/concept-mappings/proposals`）：仅创建 `proposed` 待审项，不改变任何已生效映射或临床行为；支持单条与批量提出（人类 `manual`、智能体 `agent-proposal`、医院术语外部同步 `external-sync` 并保留医院侧 `externalReviewerId` 作参考）；经 `CommandExecutor` 执行并保留幂等回执与审计；`assist` Agent Grant 在 `sandbox` 与 `live` 双世界均可直接调用（无需 `--yes`），但禁止在只读 `codemode` 中编排。
- `catalog.concept-mappings.approve` / `catalog.concept-mappings.reject` / `catalog.concept-mappings.deprecate`（`mode: 'command'`、`risk: 'high-risk-write'`、`identities: ['human']`、`roles: ['administrator']`、`worlds: ['sandbox', 'live']`）：仅限 `administrator` 岗位人类执行（human CLI 须传 `--yes`），严禁暴露给内置助手或任何外部 Agent Grant（含 `sandbox` 下的 `evaluation` 授权，CLI 本地预检以退出码 `3`、服务端授权签发与网关均以 `403 OPERATION_IDENTITY_NOT_ALLOWED` 拒绝；业务层保留 `CONCEPT_MAPPING_REVIEW_HUMAN_ONLY` 纵深防御），且禁止自审（操作网关与数据库约束双防，返回 `CONCEPT_MAPPING_SELF_REVIEW_FORBIDDEN`）。

仅当 `reviewStatus = 'approved'`、`relation = 'exact'` 且 `effectiveDate <= 判断日期`（并在按 `approvedAt` / `deprecatedAt` 回看历史判断日期时处于生效窗口内）的映射才参与临床事实总账规范化、专病评分、红线拦截与住院诊断正式编码放行；`close` / `broader` / `narrower` 只作提示。驳回进入 `rejected` 终态；作废进入 `deprecated` 终态并保留 `approvedAt` 供历史回看。改版须提出新行走审核，批准新行时在同一事务内先原子作废同映射键下旧 `approved` 行；外部同步（`external-sync`）以 `proposed` 入库，支持成批审核通过或驳回。

```bash
clinmesh catalog concept-mappings list --review-queue-only
clinmesh catalog concept-mappings list --domain diagnosis --as-of 2026-08-24
clinmesh catalog concept-mappings propose --input @concept-mappings-propose.json --idempotency-key <key>
clinmesh catalog concept-mappings approve --input @concept-mappings-approve.json --idempotency-key <key> --yes
clinmesh catalog concept-mappings reject --input @concept-mappings-reject.json --idempotency-key <key> --yes
clinmesh catalog concept-mappings deprecate --input @concept-mappings-deprecate.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id catalog.concept-mappings.propose --idempotency-key <key>
clinmesh command receipt get --operation-id catalog.concept-mappings.approve --idempotency-key <key>
```

常见冲突与恢复：`CONCEPT_MAPPING_PENDING_CONFLICT`（409）表示同映射键已存在待审项；`CONCEPT_MAPPING_REVISION_CONFLICT`（409）表示被取代旧行已非当前生效版本，须刷新列表后重新提出改版；`CONCEPT_MAPPING_STATE_CONFLICT`（409）表示目标记录状态不允许当前流转；传输结果未知时沿原 `operation-id` 与原 `idempotency-key` 先查询 `command receipt get`。

## 外部报告入账与修订链回执（`evidence.external-report.*`）

外院上传（`external-evidence-source`）与院内诊断报告入站流（`diagnostic-report-feed`）统一通过 `evidence.external-report.ingest`（`POST /api/his/v1/evidence/external-reports/ingest`，`risk: 'write'`、`identities: ['human', 'system']`、`worlds: ['sandbox', 'live']`）入账为 FHIR R5 `DiagnosticReport`、`Observation`（及可选 `DocumentReference`），并在 `external_report_receipt` 记录不可覆盖的线性修订链回执；系统主体按报告类别隔离授权（检验 `lis-system`、影像／检查 `ris-system`、病理 `pathology-system`）。

```bash
clinmesh evidence external-report ingest --input @external-report.json --idempotency-key <key>
clinmesh evidence external-report list --orphan-only --limit 50 --offset 0
clinmesh command receipt get --operation-id evidence.external-report.ingest --idempotency-key <key>
```

- **幂等与冲突**：按 `(ingestionChannel, sourceSystem, fillerReportNo, sourceRevision)` 判重；未提供 `sourceRevision` 时以规范化报告内容（含 `reportStatus`）的 SHA-256 作为修订号。重复投递返回 `outcome: 'duplicate'`；命中幂等键但内容或状态不一致返回 `409 EXTERNAL_REPORT_IDEMPOTENCY_CONFLICT`（`diagnostic-report-feed` 通道标记为可转 `idempotency-conflict` 死信，`external-evidence-source` 通道直接向调用方返回冲突错误）。附件 `documentReference.url` 仅允许 `https:` 与 `urn:` 安全协议；跨患者或跨报告复用已有 `documentId` 返回 `409 EXTERNAL_REPORT_DOCUMENT_CONFLICT`。
- **修订链与撤回**：终审后 `amended`、`corrected`、`appended`、`entered-in-error` 各自新增一行回执（`supersedesReceiptId`）及 `DiagnosticReport` 新版本，原版永不覆盖且链不分叉；已撤回（`entered-in-error`）报告链不可被后续非撤回修订静默恢复（返回 `409 EXTERNAL_REPORT_RETRACTED`）；`cancelled` 与 `unknown` 状态不入账；修订号或签发时间早于当前链头的乱序晚到消息不入链，记审计并返回 `acknowledged: true` 让入站游标正常前进。
- **分页、作用域与孤儿队列**：`evidence.external-report.list` 支持 `--limit`（默认 `50`、硬上限 `100`）与 `--offset`（默认 `0`）；仅 `administrator` 可查全院回执与全院 `orphanCount`，非管理员查询必须指定 `--patient-id`（缺省返回 `403 PATIENT_SCOPE_REQUIRED`）且仅返回该患者维度孤儿数。无关联 `ServiceRequest` 的报告仅在 `diagnostic-report-feed` 通道进入孤儿队列（可用 `clinmesh evidence external-report list --orphan-only` 排查）；外院上传（`external-evidence-source`）不进孤儿队列。患者人口学信息不匹配时转入既有身份隔离队列（`local_ingestion_quarantine`），不落账 `external_report_receipt`。

## 专病包正式安装与不可变版本

管理员本人先核对受信发布者，再将离线制品编码为 `archiveBase64`，通过结构化 JSON 输入安装。安装按当前工作区登记，跨 Epoch 保留，成功不代表已启用；历史版本、字节与算子锁永久保留。CLI 输入文件或 stdin 的上限仅对此操作放宽至 16 MiB 归档的 Base64 大小加 JSON 开销，其他操作仍为 1 MiB。需要高危确认 `--yes`，Agent 授权不能代理执行安装。

```bash
clinmesh admin disease-packs trusted-publishers list
clinmesh admin disease-packs install --input @pack-install.json --idempotency-key <install-key> --yes
clinmesh command receipt get --operation-id admin.disease-packs.install --idempotency-key <install-key>
clinmesh admin disease-packs versions list
clinmesh admin disease-packs versions list --pack-id <pack-id>
```

`pack-install.json` 输入形状（`archiveBase64` 填完整 tar.gz 字节的规范 Base64；此处为编码形状示例）：

```json
{
  "archiveBase64": "H4sIAAAAAAAA/w=="
}
```

输入只接受 `archiveBase64`。归档前后分别限制编码长度与解码后 16 MiB 大小，不接受 URL、本机路径、公钥或 `trustLevel`。`live` 必须有当前受信发布者签名；`sandbox` 仅在没有签名且 `signingKeyId=null` 时接收开发包。有签名却无效或不受信时，两个世界都失败。原始对象、目录和旧激活入口不能绕过 live 信任边界。

安装响应为 `installed` 与 `version`；版本查询返回 `items`，包含原 `manifest`/`signature`、`compatibility`、`examResult`、`operatorLocks`、`artifactKey`、信任和安装署名。`terminologyDependencies` / `referenceDataDependencies` 可显式声明 `optional: true`；缺失的可选资料保存在安装时兼容快照 `compatibility.missingOptionalDependencies`，含 `kind`、`id` 和 `versionRange`，查询时如实返回，不伪装为已满足。必需依赖缺失仍拒绝安装；最小参考种子仅能满足它自身的明确发行标识。制品考卷实际执行算子和全部公共陷阱，零模型调用；兼容性使用实际平台版本、当前工作区已安装依赖及实际参考发行版/来源，不把最小种子解释为全量术语库，也不联网获取依赖。查询当前生效包继续使用原临床目录，不能以安装顺序推断生效版本。

超时或连接中断时，先以原幂等键恢复原回执，再决定是否重发同一输入；不要换键重复安装。`command receipt get` 对安装操作按工作区跨 Epoch 查询，即使当前 Epoch 已切换，也必须使用原操作者和原管理员岗位；其他命令仍沿用自身的 Epoch 回执边界。`PACK_ARCHIVE_REJECTED` 表示编码、大小或归档布局不合规；`PACK_SIGNATURE_INVALID` 表示校验和或签名无效；`PACK_PUBLISHER_UNTRUSTED` 表示当前发布者/密钥未受信或 live 收到未签名制品；`PACK_INCOMPATIBLE` 列出缺少的平台、包或资料依赖，交部署方核对实际发行版；`PACK_EXAM_FAILED` 表示考卷未通过。上述错误为 422，不登记版本。409 `PACK_VERSION_CONTENT_CONFLICT` 须保留既有包版本并为新内容升包版本；409 `PACK_OPERATOR_VERSION_CONFLICT` 须为改变的实现升算子版本，停用、重启或换工作区都不能解除历史锁。文件或提交故障先核对回执，再以原键和同一制品续跑，禁止手工覆盖内容寻址文件。备份必须包含数据库和 `disease-pack-artifacts/disease-packs/` 的全部历史字节，详见[部署指南](../../../../docs/guides/deployment.md#专病包制品安装与备份)。

## sandbox 开发目录显式重载

仅管理员本人可在已登记本地目录能力的 sandbox 开发进程使用 `dev-reload`，human CLI 须带 `--yes`；全部 Agent Grant 与内置助手均不能代理。部署方通过只读环境配置 `CLINMESH_DISEASE_PACK_DEV_DIRECTORIES` 登记目录逻辑键，配置和构建步骤见[制作手册](../../../../docs/guides/disease-pack-authoring.md#sandbox-开发目录显式重载)。刷新已构建的 v2 目录后，按“显式重载 → 独立启用 → 查询确认”操作：

```bash
clinmesh admin disease-packs dev-reload --input @pack-dev-reload.json --idempotency-key <reload-key> --yes
clinmesh command receipt get --operation-id admin.disease-packs.dev-reload --idempotency-key <reload-key>
clinmesh admin disease-packs versions list --pack-id <pack-id>
clinmesh admin disease-packs enable --input @pack-enable.json --idempotency-key <enable-key> --yes
clinmesh admin disease-packs versions list --pack-id <pack-id>
```

`pack-dev-reload.json` 仅含部署方登记的逻辑键：

```json
{
  "directoryKey": "candidate"
}
```

成功响应沿用安装的 `installed` 与 `version`，未签名包标记 `dev-unsigned`。重载复用正式验签、兼容性、算子锁和制品考卷，只有通过后才登记不可变版本；安装本身保留原范围及主体选择，文件变化不自动生效。新内容升包版本，实现变化升算子版本；同内容重载可返回既有版本，同键重放优先恢复原回执，目录已变化或删除也不重新读取。结果未知时用原 `operation-id`、原键、原操作者及岗位跨 Epoch 查询回执。

`403 PACK_DEV_RELOAD_NOT_ALLOWED` 表示库内世界、运行装配、实际开发模式或本地目录能力不满足；live 和生产在读取开发文件前拒绝，运行发现面隐藏重载入口。目录映射中的绝对路径或 `..` 导致启动配置校验失败，由部署方修正。请求未知键返回 400 PACK_DIR_NOT_ALLOWED，链接逃逸返回 422 PACK_ARCHIVE_REJECTED；超限或读取中变化也返回后者，修复目录并完成构建后沿原键恢复。其余签名、兼容、考卷及版本冲突沿用正式安装错误；失败保留上一已安装与启用版本。

## 专病包范围启停与考卷

管理员本人独立启用已安装版本；升级就是在同一范围启用新版本。全院范围为 `{"kind":"hospital"}`，科室范围为 `{"kind":"department","departmentCode":"<目录中的科室代码>"}`。先查版本列表中的 `enablements`，创建带 `expectedRevision: 0`，修改带所读 `revision`。科室记录优先于全院，明确停用也覆盖全院；只有没有科室记录才继承。全院停用保留明确科室启用。停用保留版本、署名与历史读取能力。

```bash
clinmesh admin disease-packs enable --input @pack-enable.json --idempotency-key <enable-key> --yes
clinmesh admin disease-packs disable --input @pack-disable.json --idempotency-key <disable-key> --yes
clinmesh command receipt get --operation-id admin.disease-packs.enable --idempotency-key <enable-key>
clinmesh command receipt get --operation-id admin.disease-packs.disable --idempotency-key <disable-key>
```

`pack-enable.json` 为 `{"packId":"<pack-id>","packVersion":"<version>","scope":{"kind":"hospital"},"expectedRevision":0,"note":"启用依据"}`；`pack-disable.json` 为 `{"packId":"<pack-id>","scope":{"kind":"hospital"},"expectedRevision":1,"note":"停用依据"}`。两个操作均为 `risk: 'high-risk-write'`、`identities: ['human']`，只接受管理员人类；智能体不能直接写入。409 `PACK_ENABLEMENT_REV_CONFLICT` 时重新读取当前记录并让管理员核对；409 `PACK_VERSION_NOT_INSTALLED` 时先安装目标版本；404 `PACK_DEPARTMENT_NOT_FOUND` 时核对当前医院目录。原键回执恢复按工作区、原操作者与原岗位跨 Epoch 读取，重复回执不重做。启停不重启，在途计算继续使用已取到的旧版本；当前范围变更不改写病例覆盖、退出或阶段记录。

管理员可使用纯机器制品考卷与全部公共陷阱验证候选专病包（零模型调用、零 `Case Truth` 泄漏）；考卷查询不安装或启用：

```bash
clinmesh admin disease-packs trusted-publishers list
clinmesh admin disease-packs exam-run
clinmesh admin disease-packs exam-run --pack-id coronary-cad --pack-version <version> --as-of 2026-12-10T08:00:00Z
clinmesh admin disease-packs exam-run --pack-dir <shipped-pack-dir> --pack-id <pack-id> --pack-version <version>
```

`admin.disease-packs.trusted-publishers.list` 沿用管理员查询身份规则，只返回部署方配置的 `publisher`、`keyId`、`algorithm` 与 `publicKeyFingerprint`（Ed25519 SPKI DER 的 SHA-256），同一发布者可有多把轮换密钥。配置原文、公钥原文、文件位置及私钥不在响应中；运行时只提供查询，配置变更由部署方离线完成后重启生效。`PACK_TRUST_CONFIG_INVALID` 表示部署配置重复、冲突、算法或公钥无效，需由部署方核对；不要通过业务命令上传密钥。离线作者构建、签名、验签与考卷步骤见[专病包制作手册](../../../../docs/guides/disease-pack-authoring.md#离线作者构建签名与校验)。

本查询也接受已安装但尚未启用的精确版本，不要求先激活，当前临床生效项保持不变。`admin.disease-packs.exam.run` 按精确 `packVersion` 与 `asOf` 在独立合成考场验证 v2 制品，始终运行全部公共陷阱；报告用 `artifacts` 绑定包版本和 `contentHash`，用 `gateVersion` 标明门禁版本，`checks` 区分 `executed`、`not-run` 与 `not-applicable`。包内 `operatorChecks` 实际经宿主过滤事实并执行 QuickJS，错误输出或超时不能通过；每次冷编译、实例装载与执行共用 50 ms 本线程 CPU 预算，超限原因是 `cpu-budget-exceeded`；独立 1000 ms 墙钟看门狗只在中断回调检查，原因仍为 `wall-clock-timeout`。两者诊断保留在失败病例的 `observed.operatorChecks[].failure`，按 CPU／墙钟测量、中断次数和原始异常核查，不能把调度等待解释为结果不符，也不能用重试替代失败考卷。缺少算子预期返回 `422 PACK_EXAM_FAILED`，缺少必要考场/评分能力返回 `EXAM_HARNESS_UNAVAILABLE` / `EXAM_SCORER_UNAVAILABLE`。报告保留五层归因 `failureSummaryByLayer` 与 `activationGateSummary`；`sourceAudit`、`officialOperatorLocks`、`frozenBaseline` 为 `not-run`，`migrationDiffCount` 与 `activePacksRegressionPassed` 为 `null`，`packAdditionAudit.measurementBasis` 为 `unmeasured`。仓库源码审计、官方锁与十例冻结比较通过 `pnpm disease-pack:check <pack-id>` 实际执行；不要把制品报告解释为仓库回归通过。

升级时先备份主库与全部历史制品，启动会核验各 Epoch 原激活对应的制品、批准指纹与署名，只有当前 Epoch 的明确批准形成全院当前项。`PACK_LEGACY_CONVERSION_FAILED` 或 `PACK_LEGACY_CONVERSION_CONFLICT` 时保留原来源与诊断，停止启动，由部署方补回原件或核对冲突后重试。成功转换后旧激活操作及恢复入口退役，按 `enable` / `disable` 办理。新建或升级均不因目录里存在 draft/retired 文件而自动启用。

## 部署策略治理（8 项外发与凭据边界）

管理员可通过受控 HIS 操作读取与修改 8 项部署策略（`externalLlm`、`cloudAndBrowserVoice`、`remoteDistribution`、`localFileExport` 及按角色白名单 `localFileExportAllowedRoles`、`pluginWriteBusinessDb`、`byokModelKeys`、`localCliCredentials`、`externalAgentGrants`）。`admin.deployment-policy.update` 在 `hisOperationCatalog` 中为 `risk: 'high-risk-write'`、`identities: ['human']`、`roles: ['administrator']`、`idempotency: 'required'`（人类 CLI 须显式传 `--yes` 并提供幂等键，且仅人类管理员可执行，Agent 授权不可修改部署策略）：

```bash
clinmesh admin deployment-policy get
clinmesh admin deployment-policy update --input @deployment-policy.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id admin.deployment-policy.update --idempotency-key <key>
```

诊前原件策略由 `patientDocuments` 整组更新。`fileBytes` 是单件上限，`sessionBytes` 是会话累计上限且不能小于单件上限，`retentionDays` 是新上传原件保留天数。省略该组沿用原策略。示例 `{"patientDocuments":{"fileBytes":8388608,"sessionBytes":33554432,"retentionDays":30}}`。

修改立即持久化到运行时 `.data/runtime-assembly.json` 的 `deploymentPolicy` 字段并写入 `AuditEvent`，`PUT /api/assembly/v1/profile` 保存模块装配时会保留已生效的 `deploymentPolicy`。当某项策略处于关闭态时，服务端对应外发或凭据入口返回确定性错误 `403 DEPLOYMENT_POLICY_DISABLED`。

## 统一数据目录、数据包与远程仓治理（`clinmesh data`）

管理员通过 `clinmesh data` 命令族管理统一数据目录（`DataCatalogStore`）、声明式医院配置包／参考数据包／病例包及外部 Artifact Remotes。所有命令均需要管理员人类会话档案（`--profile <name>`）。

```bash
clinmesh data list --profile <name> --category hospital --classification synthetic
clinmesh data inspect <asset-id> --profile <name> --version <version>
clinmesh data schema <asset-id> --profile <name> --version <version>
clinmesh data sync --profile <name>
clinmesh data pack list --profile <name> --pack-kind hospital-config-pack
clinmesh data pack verify --profile <name> --pack-id <id> --version <version>
clinmesh data pack activate --profile <name> --pack-kind hospital-config-pack --pack-id <id> --version <version>
clinmesh data pack switch --profile <name> --pack-kind hospital-config-pack --pack-id <id> --version <version>
clinmesh data pack rollback --profile <name> --pack-kind hospital-config-pack --pack-id <id>
clinmesh data pack push --profile <name> --remote-id <remote-id> --pack-id <id> --version <version>
clinmesh data pack pull --profile <name> --remote-id <remote-id> --pack-id <id> --version <version>
clinmesh data pack export --profile <name> --pack-id <id> --version <version> --output-dir <dir>
clinmesh data pack import --profile <name> --bundle-dir <dir>
clinmesh data remote list --profile <name>
clinmesh data remote discover <remote-id> --profile <name>
```

数据包激活、切换与回滚严格遵循 **Epoch 版本冻结（Epoch Version Freeze）**：工作空间级切换仅记录为下次新 `Epoch` 生效（`effectiveFor: "next-epoch"`），绝不改写已激活或历史 `Epoch` 的快照与绑定；直接修改 `epoch:*` 作用域会返回 `EPOCH_BINDING_IMMUTABLE`。`pack push` 强制执行两区隐私隔离：含 `controlled-deidentified` 分类（或 `origin: deidentified-real` / `redistribution: false`）的病例包仅允许推送到 `private` 远程仓，推送到 `public` 远程仓会被拒绝并返回 `REMOTE_VISIBILITY_VIOLATION`。`pack export` 与 `pack import` 仅操作已校验的 `clinmesh.pack.v1` 内容寻址包（含 `manifest.json`、`checksums.json` 与去标识声明校验）；只读 `--pack-dir` 与 `--bundle-dir` 仅允许位于工作空间 `data/` 或运行时 `.data/` 根目录下，而 `pack export` 的 `--output-dir` 必须指向运行时 `.data/` 下的专用导出子目录（禁止指向 Zone 1 `data/`、`.data/` 根目录或 `packs/`、`blobs/`、`lake/` 等受保护存储目录），越界或重叠路径返回 `INVALID_PATH`。

## 职工账号与一次性激活码（`identity.staff-account.*`）

管理员可在 `sandbox` 与 `live` 两个世界通过统一入口查询工作空间职工清单、可选科室与病区，并为新职工创建账号与岗位绑定：

```bash
clinmesh admin staff-accounts list
clinmesh admin staff-accounts create --input @staff-account.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id identity.staff-account.create --idempotency-key <key>
```

- `identity.staff-account.list`（`GET /api/his/v1/identity/staff-accounts`）为只读查询，返回当前医院本级机构、所有可选科室与病区以及职工激活状态。
- `identity.staff-account.create`（`POST /api/his/v1/identity/staff-accounts`）在 `hisOperationCatalog` 中为 `risk: 'high-risk-write'`、`roles: ['administrator']`、`identities: ['human']`、`worlds: ['sandbox', 'live']`：**仅允许人类管理员执行，严禁任何 Agent 调用（含 `sandbox` 下的 `evaluation` 授权，CLI 本地预检以退出码 `3`、服务端授权签发与网关均以 `403 OPERATION_IDENTITY_NOT_ALLOWED` 拒绝）**；人类 CLI 执行必须显式传 `--yes`。
- 所有岗位均必选所属科室 `departmentId`（选择医院本级机构表示“全院出诊”，支持在同一请求中配置多条岗位行以支持多科室执业）；住院医生（`inpatient-doctor`）与病区护士（`ward-nurse`）必选所属病区 `wardId`（缺省分别返回 `400 STAFF_DEPARTMENT_REQUIRED` / `400 STAFF_WARD_REQUIRED`）。
- 创建成功响应仅一次返回 24 小时有效、单次消费的一次性激活码（系统不存储明文激活码，仅在 `verification` 表保存 SHA-256 哈希，回执与日志均不含明文激活码）。管理员将激活码交付职工后，由职工本人访问 `/activate` 自行设置至少 12 位密码（不设字符类别限制）完成激活；激活成功时原子删除哈希记录，重放返回 `400 ACTIVATION_CODE_INVALID`，超时返回 `410 ACTIVATION_CODE_EXPIRED`。

## 入站可靠性治理（数据源游标、缺口补拉与死信队列）

管理员与白名单系统主体可通过内核入站可靠性操作目录查询外部数据源游标与死信队列、触发按编号／序号补拉及重试单条死信；原始报文仅存于服务端二进制存储并在保留期满后清扫，查询与日志均仅返回 `payloadSha256` 与元数据，绝不返回原始报文。心跳中断会实时反映在 `GET /api/assembly/v1/capabilities` 对应端口的 `syncStatus: "interrupted"`。

```bash
clinmesh admin inbound sources list
clinmesh admin inbound sources list --port-key diagnostic-report-feed --source-system reference-hospital-lis
clinmesh admin inbound dead-letters list --status pending --limit 50 --offset 0
clinmesh admin inbound backfill trigger --input @inbound-backfill.json --idempotency-key <key>
clinmesh admin inbound dead-letters retry --dead-letter-id <dead-letter-id> --idempotency-key <key>
clinmesh admin inbound dead-letters discard --dead-letter-id <dead-letter-id> --resolution-note "已由院内对端重发并核验" --idempotency-key <key> --yes
clinmesh command receipt get --operation-id inbound.backfill.trigger --idempotency-key <key>
clinmesh command receipt get --operation-id inbound.dead-letter.retry --idempotency-key <key>
clinmesh command receipt get --operation-id inbound.dead-letter.discard --idempotency-key <key>
```

`inbound-backfill.json` 示例：

```json
{
  "portKey": "diagnostic-report-feed",
  "sourceSystem": "reference-hospital-lis",
  "fromSequence": 2,
  "toSequence": 4,
  "reason": "补拉序号缺口"
}
```

权限与恢复契约：

- `inbound.sources.list` 与 `inbound.dead-letters.list` 为 `mode: 'query'`、`risk: 'read'`、`identities: ['agent', 'human', 'system']`、`roles: ['administrator']`、`worlds: ['sandbox', 'live']`。待处理死信默认使用 `status: 'pending'`（严格匹配部分索引谓词 `status IN ('open', 'retrying')`）。
- `inbound.backfill.trigger` 与 `inbound.dead-letter.retry` 为 `mode: 'command'`、`risk: 'write'`、`identities: ['human', 'system']`、`roles: ['administrator']`。死信重试在二进制原文已过 30 天保留期或备份恢复缺失时，若对端支持按编号或序号回查，会自动回退补拉（可通过 `--source-id` 指定权威编号）；失败则累加 `attemptCount` 并顺延 `retainUntil`。
- `inbound.dead-letter.discard` 为 `mode: 'command'`、`risk: 'high-risk-write'`、`identities: ['human']`、`roles: ['administrator']`：因丢弃可能导致外部报告不再入账，仅允许人类管理员显式传 `--yes` 确认，并在同一事务记录 `resolvedByActorId` 与顺延 `retainUntil`；任何智能体（含 `assist` 与 `sandbox` `evaluation` 授权）及系统主体均被拒绝并返回 `403 OPERATION_IDENTITY_NOT_ALLOWED`。已解决或已丢弃的死信行不可变，重复操作返回 `409 DEAD_LETTER_ALREADY_CLOSED`；不存在返回 `404 DEAD_LETTER_NOT_FOUND`；对同步查询端口触发入站操作返回 `400 INBOUND_PORT_NOT_SUPPORTED`。

## 院内接入评估清单与只读接口探测（`admin integration-assessment`）

试点部署前，管理员与授权智能体可通过 4 项受控目录操作协同完成覆盖全部 11 个窄能力端口（`L0.5` / `L1` / `L2` / `L3`、对端按编号补拉能力、预计延迟与峰值负载、时钟同步与 ≤5 秒拉起偏差预算、诊间拉起签名方式、外围协议适配边界）的机器可读接入评估清单，并使用严格只读探测命令辅助填写草稿（完整规范与可复制模板见[院内接入评估清单与只读探测指南](../../../../docs/guides/integration-assessment.md)）：

- `admin.integration-assessment.read`（`mode: 'query'`、`risk: 'read'`、`GET /api/his/v1/admin/integration-assessment`）：查询当前工作区接入评估清单草稿、已确认正式版本、未确认变更状态及服务端已登记的白名单只读探测端点摘要。
- `admin.integration-assessment.propose`（`mode: 'propose'`、`risk: 'write'`、`identities: ['agent', 'human']`、`worlds: ['sandbox', 'live']`、`POST /api/his/v1/admin/integration-assessment/proposals`）：起草或按端口增量更新评估清单草稿（仅改草稿并留幂等回执与审计，绝不修改已确认正式清单；人类与 `assist` Agent Grant 在双世界均可调用，但禁止在只读 `codemode` 中编排）。
- `admin.integration-assessment.probe`（`mode: 'propose'`、`risk: 'write'`、`identities: ['agent', 'human']`、`worlds: ['sandbox', 'live']`、`POST /api/his/v1/admin/integration-assessment/probe`）：严格仅对服务端配置中已登记白名单端点（`CLINMESH_INTEGRATION_PROBE_ENDPOINTS` / `CLINMESH_ON_PREM_LLM_ENDPOINTS`）发起 `GET` / `HEAD` 无请求体只读探测，受部署策略（DeploymentPolicy）与服务端端点白名单双重约束并逐跳校验重定向与防 SSRF，将不含敏感正文、查询串与密钥的结构化摘要（可达性、状态码、延迟、白名单响应头摘要、实测时钟偏差与能力标签）写入评估清单草稿。
- `admin.integration-assessment.confirm`（`mode: 'command'`、`risk: 'write'`、`identities: ['human']`、`roles: ['administrator']`、`worlds: ['sandbox', 'live']`、`POST /api/his/v1/admin/integration-assessment/actions/confirm`）：仅允许管理员人类按 `--expected-draft-revision` 正式确认评估清单并生成不可变确认版本与审计记录，严禁任何 Agent Grant 下发或调用（含 `sandbox` `evaluation` 授权，CLI 预检与服务端均以 `403 OPERATION_IDENTITY_NOT_ALLOWED` 拒绝）。

```bash
clinmesh admin integration-assessment get
clinmesh admin integration-assessment propose --input @integration-assessment-propose.json --idempotency-key <key>
clinmesh admin integration-assessment probe --endpoint his-fhir --method GET --read-only-path /metadata --port-key diagnostic-report-feed --idempotency-key <key>
clinmesh admin integration-assessment confirm --expected-draft-revision 1 --idempotency-key <key>
clinmesh command receipt get --operation-id admin.integration-assessment.propose --idempotency-key <key>
clinmesh command receipt get --operation-id admin.integration-assessment.probe --idempotency-key <key>
clinmesh command receipt get --operation-id admin.integration-assessment.confirm --idempotency-key <key>
```

常见拦截与恢复：探测未登记端点返回 `403 PROBE_ENDPOINT_NOT_ALLOWLISTED`；重定向跳出服务端白名单返回 `403 PROBE_REDIRECT_NOT_ALLOWLISTED`；触发云元数据或 DNS 重绑定防线返回 `403 PROBE_SSRF_BLOCKED`；受部署策略关闭外部出口返回 `403 DEPLOYMENT_POLICY_DISABLED`；草稿不存在或修订号冲突返回 `409 INTEGRATION_ASSESSMENT_DRAFT_NOT_FOUND` / `409 INTEGRATION_ASSESSMENT_DRAFT_CONFLICT`；智能体尝试确认返回 `403 OPERATION_IDENTITY_NOT_ALLOWED` / `403 OPERATION_NOT_ALLOWED`。传输结果未知时沿原 `operation-id` 与原 `idempotency-key` 先查询 `command receipt get`。

## 模型用量按功能配额、优先级与并发上限（`admin model-usage feature-quotas`）

管理员人类可通过受控目录操作查询与设置当前工作区全部 26 个模型功能标签的优先级（`interactive` / `background`）、启用开关、请求／Token／人民币金额上限与功能级并发上限（`1..1024`）。新增的 5 个后台功能标签（`previsit_intake`、`followup_agent`、`clinical_digest`、`background_draft`、`external_document_extraction`）默认优先级为 `background`，其余 21 个既有标签默认 `interactive`；未配置的功能视为不限且不自动建行（版本为 `0`），首次配置传 `expectedVersion: 0`，后续修改传当前版本号，冲突返回 `409 EXPECTED_VERSION_CONFLICT`。

- `admin.model-usage.feature-quotas.read`（`mode: 'query'`、`risk: 'read'`、`identities: ['human']`、`roles: ['administrator']`、`worlds: ['sandbox', 'live']`、`GET /api/his/v1/admin/model-usage/feature-quotas`）：查询当前工作区全部功能的优先级、启用状态、上限、并发上限、在途数、已用、预占与剩余。
- `admin.model-usage.feature-quotas.update`（`mode: 'command'`、`risk: 'write'`、`identities: ['human']`、`roles: ['administrator']`、`worlds: ['sandbox', 'live']`、`PUT /api/his/v1/admin/model-usage/feature-quotas/:feature`）：按预期版本与幂等键设置单个功能的优先级、启用、请求／Token／金额上限与并发上限，写入 `command_receipt` 与 `audit_log`。两个操作均仅允许管理员人类调用，严禁暴露给内置助手或任何外部 Agent Grant（含 `sandbox` 下的 `evaluation` 授权，CLI 预检以退出码 `3`、服务端以 `403 OPERATION_IDENTITY_NOT_ALLOWED` 拒绝）。

```bash
clinmesh admin model-usage feature-quotas get
clinmesh admin model-usage feature-quotas update --input @feature-quota-update.json --idempotency-key <key>
clinmesh command receipt get --operation-id admin.model-usage.feature-quotas.update --idempotency-key <key>
```

`feature-quota-update.json` 示例：

```json
{
  "feature": "clinical_digest",
  "expectedVersion": 0,
  "priority": "background",
  "enabled": true,
  "requests": 20,
  "tokens": null,
  "cny": null,
  "concurrencyLimit": 2
}
```

准入与保护规则：模型调用在同一事务内按部署 → 工作区 → 功能三级预占。功能级在途尝试达到 `concurrencyLimit` 时拒绝并返回 `409 MODEL_CONCURRENCY_LIMIT`（范围 `feature`，维度 `concurrency`）；部署与工作区两级各有后台占比上限 `backgroundSharePercent`（默认 `50`%，工作区级随 `PUT /api/model-usage/control` 一并更新，部署级沿用服务端配置），`routine` 后台调用超过该比例时返回 `409 MODEL_BACKGROUND_SHARE_LIMIT`，`urgent` 后台调用与前台调用仅受完整上限约束。传输结果未知时保留原 `idempotency-key` 先查询 `admin.model-usage.feature-quotas.update` 回执。

## 科室值班与备班（`admin duty-roster`）

人类管理员通过以下命令设置、分页查询与撤销排班。三个操作仅允许管理员人类会话，所有 Agent Grant（包括 `sandbox evaluation`）及内置助手均被拒绝。查询为 `mode: 'query'`、`risk: 'read'`；设置与撤销为 `mode: 'command'`、`risk: 'write'`，须提供稳定幂等键。三项命令均不要求 `--yes`；设置与撤销属于院务排班，沿用功能级模型配额管理的普通写入分级，高危确认仅由目录中的 `high-risk-write` 决定。

```bash
clinmesh admin duty-roster list --organization-id <department-id> --duty-kind on-duty --limit 50 --offset 0
clinmesh admin duty-roster set --input @duty-roster-set.json --idempotency-key <key>
clinmesh admin duty-roster revoke --roster-entry-id <roster-entry-id> --reason "提前交班" --idempotency-key <key>
clinmesh command receipt get --operation-id admin.duty-roster.set --idempotency-key <key>
clinmesh command receipt get --operation-id admin.duty-roster.revoke --idempotency-key <key>
```

`duty-roster-set.json` 合成示例：

```json
{
  "practitionerRoleId": "synthetic-outpatient-role",
  "organizationId": "synthetic-department",
  "dutyKind": "on-duty",
  "startsAt": "2026-08-25T00:00:00.000Z",
  "endsAt": "2026-08-26T00:00:00.000Z",
  "note": "跨科值班"
}
```

目标须为生效门诊医生岗位，科室须为有效科室组织，可以覆盖该岗位所属组织以外的科室。时间使用业务时钟 UTC 毫秒格式与左闭右开 `[startsAt, endsAt)` 窗口，单条不超过 7 天；窗口结束或撤销后自动失效。查询 `--from` / `--to` 筛选与该范围相交的记录，包含已撤销和过期记录。值班 `on-duty` 仅增加该科室闭环、照护计划及患者主体单元池的读取、认领与患者级只读，写入须先成为个人成员；备班 `backup` 只作为升级查找候选，接手后才获得事项访问。两者均不扩展门诊或住院单元池权限。

`DUTY_ROSTER_WINDOW_INVALID`（422）要求核对格式、先后顺序、7 天上限及结束是否早于当前业务时间；`DUTY_ROSTER_TARGET_INVALID`（422）要求核对目标岗位生效状态与门诊医生职责；`STAFF_DEPARTMENT_NOT_FOUND`（404）要求核对科室；`DUTY_ROSTER_ENTRY_NOT_FOUND`（404）表示当前工作区与 Epoch 中无该记录。重复撤销返回首次撤销记录与原因。传输结果未知时保留原输入及原幂等键，先查询对应操作回执，再决定恢复原意图。

## 第 ② 档审批设置与运维提议治理（`agent-write-approval.*`）

管理员可按操作目录逐项配置第 ② 档非临床事实写入操作的审批模式（`per-item` 逐条审批、`batch` 批量确认、`auto` 免审批；未配置项默认 `per-item`），并决定外部 Agent Grant 可提议哪些第 ② 档运维操作（如 `inbound.backfill.trigger`、`inbound.dead-letter.retry`、`inpatient.pci-data.prepare`、`admin.pci-case.prepare`、`admin.authored-case-pack.prepare`）：

- `agent-write-approval.read`（`mode: 'query'`、`risk: 'read'`、`identities: ['human']`、`roles: ['administrator']`、`GET /api/his/v1/admin/agent-write-approval`）：读取当前全部可提议的第 ② 档操作清单、所属模块、生效审批模式与当前 `assemblyVersion`；仅限人类管理员调用，所有智能体及非管理员角色被拒绝。
- `agent-write-approval.update`（`mode: 'command'`、`risk: 'high-risk-write'`、`identities: ['human']`、`roles: ['administrator']`、`PUT /api/his/v1/admin/agent-write-approval`）：按 `expectedAssemblyVersion` 并发更新一项或多项第 ② 档操作审批模式并落审计与回执（人类 CLI 须显式传 `--yes` 与 `--idempotency-key`；严禁任何 Agent Grant 下发或调用）。所有 `high-risk-write` 操作绝不出现在清单中，强制提交不可提议操作返回 `403 OPERATION_NOT_PROPOSABLE`；并发版本冲突返回 `409 ASSEMBLY_VERSION_CONFLICT`。
- 保存结果持久化在 `runtime-assembly.json` 的 `agentWriteApproval` 字段中，更新模块装配、数据包或部署策略时保留已有设置；`GET /api/assembly/v1/capabilities` 的 `agentWriteApproval` 字段仅对外反映当前生效模式（不暴露配置明细）。
- 签发外部 Agent Grant 时，通过 `--propose-operation <id>` 授予第 ② 档提议权限（写入 `agent_grant_operation.access_kind = 'propose'`）；对非患者运维提议，管理员可在工作台「非患者待批准列表」或经 `clinmesh agent-action list --non-patient-only` / `clinmesh agent-action approve` 逐条或批量批准。

```bash
clinmesh admin agent-write-approval get
clinmesh admin agent-write-approval update --input @agent-write-approval.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id agent-write-approval.update --idempotency-key <key>
```

`agent-write-approval.json` 合成示例：

```json
{
  "expectedAssemblyVersion": "2026-12-09T00:00:00.000Z",
  "operations": {
    "inbound.backfill.trigger": "batch",
    "inbound.dead-letter.retry": "per-item"
  }
}
```

## 沙盘问诊对讲

仅管理员本人可在 sandbox 切换。将当前门诊个案 ID、模式和问诊版本写入 mode.json，例如 `{"caseId":"case-1","mode":"human-roleplay","expectedConsultationVersion":2}`。版本冲突时先重读当前问诊。切回 `simulated-agent` 会撤销该问诊的对讲入口，末条提问未答时触发补答。

```bash
clinmesh admin consultation-mode set --input @mode.json --idempotency-key <key> --yes
```

真人模式切换成功后，按 [一次性患者入口](../clinmesh-registration/SKILL.md) 签发。禁止将对讲授权委派给智能体。
