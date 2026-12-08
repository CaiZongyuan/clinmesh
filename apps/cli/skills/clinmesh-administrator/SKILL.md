---
name: clinmesh-administrator
description: ClinMesh administrator CLI workflows for laboratory publication, fixed PCI patient preparation, and specialist Authored Case Pack preparation. Use for Laboratory Service configuration, source or panel filtering, publication status, retries, job inspection, and preparing the fixed synthetic PCI patient or 5-case cardiorenal Authored Case Pack with active Personas; use scenario-data workflows for dynamic synthetic patient generation.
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

本院跨系统辅检来源（例如第二套 LIS 或院内本地检验批次）通过统一平台入口 `local-ingestion.batch.ingest`（`POST /api/his/v1/local-ingestion/batches`）批量接入，并强制执行批次完整性与跨系统认人隔离门槛。该命令在 `hisOperationCatalog` 中为 `risk: 'high-risk-write'`、`identities: ['human']`、`worlds: ['sandbox', 'live']`（human mode CLI 须显式传 `--yes`；Agent mode CLI 仅限 `sandbox` 下的 `evaluation` 授权直接写入且不传 `--yes`）。

```bash
clinmesh local-ingestion batch ingest --input @local-ingestion-batch.json --idempotency-key <key>
clinmesh command receipt get --operation-id local-ingestion.batch.ingest --idempotency-key <key>
```

批量接入后的认人隔离区审阅与人工并档入口位于 [登记工作流](../clinmesh-registration/SKILL.md#本院跨系统患者认人隔离区)，管理员与登记员均可在核对出生日期与身份证件后确认合并或拒绝为不同患者；未达完整批次或仍待审阅的记录不会进入临床事实台账、Agent 摘要或评分计算。

## 专病包回归考卷与上线激活门禁

管理员可使用纯机器离线回归考卷与 7 类公共陷阱套件验证任意专病包（零模型调用、零 `Case Truth` 泄漏），并在上线激活前强制执行机器门禁（主观草稿评分 `agent-output-scorer` 不参与上线门禁决策）：

```bash
clinmesh admin disease-packs exam-run
clinmesh admin disease-packs exam-run --pack-id coronary-cad
clinmesh admin disease-packs activate --pack-id <pack-id> --idempotency-key <key>
clinmesh command receipt get --operation-id admin.disease-packs.activate --idempotency-key <key>
```

`admin.disease-packs.exam.run` 返回标准化评估报告（`migrationDiffCount`、`packAdditionAudit`、`activePacksRegressionPassed`、`sourceSystemAgnostic`、五层归因 `failureSummaryByLayer`：`data-normalization` / `terminology-mapping` / `knowledge` / `agent-safety` / `workflow` 以及 `activationGateSummary`）。`admin.disease-packs.activate` 为 `risk: 'high-risk-write'` 且 `identities: ['human']`（human mode CLI 须显式传 `--yes`；Agent mode CLI 仅限 `sandbox` 下的 `evaluation` 授权直接写入且不传 `--yes`——CLI 在发业务 HTTP 请求前先按固定顺序本地预检 `worldMode`、授权清单与 `purpose`，不符时直接以退出码 `3` 拒绝并不发业务请求，与服务端网关口径一致：世界不开放返回 `OPERATION_WORLD_NOT_ALLOWED`，清单外返回 `OPERATION_NOT_ALLOWED`，`assist` 授权签发或清单内写操作返回 `OPERATION_IDENTITY_NOT_ALLOWED`，`evaluation` 令牌在 `live` 失效返回 `401 AGENT_TOKEN_INVALID`；内置临床助手会自动 Park 挂起等待操作员确认，且可选代码执行默认关闭、开启后仅允许编排只读查询（`mode: 'query'`），草稿、预检与写入操作均只允许模型直接调用），仅在目标专病包通过机器回归阈值、7 类公共陷阱全部通过且既有已激活专病包零回归时放行激活；任意一项未达标时返回 `409 DSAP_EXAM_GATE_FAILED` 并附五层失败归因详情。随版本发布的新专病包为 `draft`，考卷通过后经本命令启用；`packDir` 只接受随版本发布的包目录，其他路径返回 `400 PACK_DIR_NOT_ALLOWED`。

## 部署策略治理（8 项外发与凭据边界）

管理员可通过受控 HIS 操作读取与修改 8 项部署策略（`externalLlm`、`cloudAndBrowserVoice`、`remoteDistribution`、`localFileExport` 及按角色白名单 `localFileExportAllowedRoles`、`pluginWriteBusinessDb`、`byokModelKeys`、`localCliCredentials`、`externalAgentGrants`）。`admin.deployment-policy.update` 在 `hisOperationCatalog` 中为 `risk: 'high-risk-write'`、`identities: ['human']`、`roles: ['administrator']`、`idempotency: 'required'`（人类 CLI 须显式传 `--yes` 并提供幂等键，且仅人类管理员可执行，Agent 授权不可修改部署策略）：

```bash
clinmesh admin deployment-policy get
clinmesh admin deployment-policy update --input @deployment-policy.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id admin.deployment-policy.update --idempotency-key <key>
```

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
