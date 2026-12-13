---
name: clinmesh-registration
description: ClinMesh registrar CLI workflows for finding or creating synthetic patients, registering outpatient visits, and starting a ready Synthetic Case Instance. Use for registrar work and the registration-to-triage handoff.
---

# ClinMesh Registration

Read [`../clinmesh-shared/SKILL.md`](../clinmesh-shared/SKILL.md) first.

Start with the registration catalog, then search by the strongest available synthetic identifier before creating a Patient Identity. A new patient and a new Registration are separate intents with separate idempotency keys. Use the returned Patient and Encounter versions rather than inventing them. `patient.create` and `registration.create` are classified as `risk: 'high-risk-write'` in `hisOperationCatalog` (human mode CLI requires `--yes`; direct Agent mode CLI writes require an explicit `evaluation` Capability Grant in `sandbox` without `--yes` — before issuing business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`, matching the server gateway where `assist` Grants reject issuance or allowlisted writes with `403 OPERATION_IDENTITY_NOT_ALLOWED`, ungranted calls reject with `403 OPERATION_NOT_ALLOWED`, and `evaluation` tokens fail in `live` with `401 AGENT_TOKEN_INVALID`; built-in Clinician Assistant parks for explicit confirmation, and optional code execution is disabled by default and restricted to read-only `mode: 'query'` operations when enabled by an administrator), whereas `registration.synthetic-case.start` and `registration.synthetic-case.start-inpatient` remain `risk: 'write'`, `identities: ['human']`, and `worlds: ['sandbox']` (direct Agent writes likewise require a `sandbox` `evaluation` Grant, and `live` rejects `sandbox`-only operations locally at exit code `3` and at the server gateway with `403 OPERATION_WORLD_NOT_ALLOWED`).

```bash
clinmesh catalog registration get
clinmesh patient search --query <name-or-identifier>
clinmesh patient create --input @patient.json --idempotency-key <key>
clinmesh registration create --input @registration.json --idempotency-key <key>
clinmesh registration list
```

Human staff only: `identity.patient-channel.entry.issue` is never available to Agents, including evaluation Grants. For a previsit use `{"scopeKind":"previsit","scopeId":"<registrationId>"}` in `entry.json`. Never include a patient ID, verification claim or birth date. The one-time token appears only on first success. Do not log it. Replaying the receipt cannot recover it; a new key replaces the old entry without clearing verification lockout. Issuance is not delivery.

```bash
clinmesh identity patient-channel entry issue --input @entry.json --idempotency-key <key> --yes
clinmesh command receipt get --operation-id identity.patient-channel.entry.issue --idempotency-key <key>
```

诊前签发首次成功的 `entryPath` 含 `/p/previsit` 和一次性片段，仅交给本次患者或代填家属，不写入日志，重放不返回链接。外院原件由患者在独立 H5 提交，禁止放进命令参数、日志或对话；复诊补件以服务器核对结果为准。

For a generated case with an active successful Patient Brief, search the registrar queue by name or medical record number, then start the normal outpatient flow. The queue returns the identity and Case/Brief/Profile revisions required for registration; it does not expose Case Truth, source Bundles, or generation configuration. Do not use the retired Virtual Patient or Scenario Dataset entrypoints.

```bash
clinmesh registration synthetic-case list --search <name-or-mrn>
clinmesh registration synthetic-case start --input @case-start.json --idempotency-key <key>
```

The ordinary and Synthetic Case paths converge on the same Registration, Encounter, and triage Queue Task. After a conflict, refresh the Synthetic Case queue before forming a new intent.

`registrationNumber` identifies this outpatient visit; `patient.identifier` identifies the patient. After either registration command, including an idempotent replay, use its returned `registrationId` or `encounterId` to find the matching row in `registration list`, paging as needed. Command receipts supply those references; the matching list row supplies `registrationNumber`. Registration work is complete when that row confirms the visit; hand its references and complete number to a triage-nurse `evaluation` Grant in `sandbox` (or human triage session) and stop acting as registrar. Keep the date and full serial value, including historical formats.

For `REGISTRATION_NUMBER_STATE_INVALID`, `REGISTRATION_NUMBER_EXHAUSTED`, or `REGISTRATION_NUMBER_AUTHORITY_RETIRED`, stop issuance and ask the administrator to preserve and verify the authority database using the [storage and recovery contract](../../../../docs/architecture/storage.md#94-标识符). Keep the original intent and key for retry after recovery. Do not replace the date, manufacture a number, reset the Scenario, or send a new intent to bypass the error.

住院登记与预交金使用 [住院工作流](../clinmesh-inpatient/SKILL.md)，与门诊登记相互独立。

已选中 Persona 的合成病例也可直接登记住院。固定 PCI 病例由管理员准备后已选用合成 Persona，无需再要求手填或选择首个修订。使用就绪摘要返回的当前 `caseId`、`activeBriefRevision`、病例修订作为 `expectedCaseRevision`，以及受信 `expectedEpoch` 和接收病区 `wardId`；首例使用 `ward-general`。该动作只创建 Patient 与住院 Encounter/Account，返回 `admissionId`，预交金为零。登记完成后交给病区护士接诊；不生成门诊挂号、排队或挂号费。状态/版本冲突后刷新病例，原键回放继续保留原回执；已消费病例继续原住院，不因管理员再次准备而获得第二次入院资格。

```bash
clinmesh registration synthetic-case start-inpatient --input @inpatient-case-start.json --idempotency-key <key>
clinmesh command receipt get --operation-id registration.synthetic-case.start-inpatient --idempotency-key <key>
```

```json
{"caseId":"synthetic-case","activeBriefRevision":1,"expectedCaseRevision":2,"expectedEpoch":"epoch-1","wardId":"ward-general"}
```

## 本院跨系统患者认人隔离区

当本院第二套 LIS 等院内辅检来源以不同外部患者编号接入，但身份证号与出生日期匹配而电话/姓名细节存在偏差、置信度低于自动合并阈值时，来件记录会先进入认人隔离区，不会写入患者临床事实台账或评分；同姓同名但出生日期不同的患者始终视为不同患者并拒绝合并。由管理员或登记员核对后执行确认并档或判定不同患者，所有操作计入 `AuditEvent` 与 `ActionTrace`。`identity-quarantine.confirm-merge` 在 `hisOperationCatalog` 中归类为 `risk: 'high-risk-write'` 且 `identities: ['human']`：human mode CLI 执行须传 `--yes`；Agent mode CLI 仅限 `sandbox` 下的 `evaluation` 授权直接写入且不传 `--yes`（CLI 在发业务 HTTP 请求前先按固定顺序本地预检 `worldMode`、授权清单与 `purpose`，不符时以退出码 `3` 拒绝并不发业务请求，与服务端网关一致：清单外返回 `OPERATION_NOT_ALLOWED`，`assist` 授权签发或清单内写操作返回 `OPERATION_IDENTITY_NOT_ALLOWED`，`evaluation` 令牌在 `live` 失效返回 `401 AGENT_TOKEN_INVALID`）；内置临床助手调用会自动 Park 挂起等待操作员明确确认；可选代码执行默认关闭，管理员开启后仅允许编排只读查询（`mode: 'query'`），所有草稿、预检与写入操作均仅允许模型直接调用。

```bash
clinmesh identity-quarantine list
clinmesh identity-quarantine list --resolution-status pending-review
clinmesh identity-quarantine confirm-merge --input @quarantine-merge.json --idempotency-key <key>
clinmesh command receipt get --operation-id identity-quarantine.confirm-merge --idempotency-key <key>
```

```json
{"candidateId":"cand-1","decision":"confirm-merge","targetPatientId":"patient-1","auditNote":"核对居民身份证号与出生日期一致，确认并档"}
```

仅在 sandbox 中，管理员本人可用 `{"scopeKind":"roleplay","scopeId":"<caseId>"}` 为真人问诊签发一次性入口。只在首次成功响应中读取 entryPath。入口已失效时，先确认仍为真人问诊，再换新幂等键签发。不要在日志中记录链接。
