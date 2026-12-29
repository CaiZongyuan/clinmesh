---
name: clinmesh-shared
description: ClinMesh CLI shared routing for authentication, trusted context, operation discovery, structured errors, idempotency, and ambiguous Command recovery. Use before any other clinmesh-* skill or whenever a ClinMesh CLI call fails.
---

# ClinMesh CLI Shared

Use `clinmesh` only against a synthetic ClinMesh environment. Complete one operation at a time through this loop: read trusted context, select the Skill matching `actor.roleCode`, inspect current state and versions, inspect an unfamiliar operation schema, execute once, then branch on the structured result. Completion means the returned state or receipt proves the intended Effect; exit code zero alone is insufficient.

## Identity

Human sessions use an explicit profile. Agent tasks receive `CLINMESH_SERVER_URL`, `CLINMESH_TOKEN`, and task identity from the runner; in Agent context omit `--profile` because the CLI fails closed instead of reading human profiles. `GET /api/auth/context` (`clinmesh context show --profile <profile>`) returns `worldMode` (`sandbox` or `live`); `GET /api/agent/v1/context` (`clinmesh context show`) returns both `worldMode` and grant `purpose` (`assist` default or `evaluation`, matching `grant.purpose`). One Agent Grant represents one Practitioner Role and carries an explicit `purpose` (`assist` default or `evaluation`). A cross-role handoff requires the runner to issue a different Grant, not a role flag. In `hisOperationCatalog`, all `mode: 'query'`, `mode: 'preview'`, and `mode: 'propose'` operations plus the sole registered recovery exception `encounter.clinical-document.sign.cancel` allow `['agent', 'human']`, whereas all other `mode: 'command'` and `mode: 'draft'` write operations are restricted to `identities: ['human']`. A `mode: 'propose'` operation only creates a pending item awaiting human review without altering any active business state (`risk: 'write'`, `identities` includes `agent`, identical across `sandbox` and `live`, executed through `CommandExecutor` with required `--idempotency-key` and receipt/audit); allowlisted `assist` Agent Grants can invoke `mode: 'propose'` in both `sandbox` and `live` without `--yes`, while human review/approval remains governed by its own operation (`high-risk-write` when affecting clinical decisions). Before sending any HIS business HTTP request, the CLI reads trusted context (`worldMode`, plus `purpose` and `grant.operationIds` for Agent tokens) and locally enforces the exact first three steps of the server gateway in fixed order (one shared rule set across `sandbox` and `live`), rejecting with exit code `3` (`type: 'authorization'`, `outcome: 'definitely_not_sent'`) and zero business HTTP requests: **1. world** (`operation.worlds` omits `worldMode` -> `OPERATION_WORLD_NOT_ALLOWED`) -> **2. Grant allowlist** (Agent mode only: `operation.id` absent from `grant.operationIds` -> `OPERATION_NOT_ALLOWED`) -> **3. identity / `sandbox` `evaluation` Grant** (`operation.identities` omits the CLI identity — allowing `agent` on `human`-only operations only when `purpose === 'evaluation'` and `worldMode === 'sandbox'`, and rejecting any `evaluation` Grant in `live` -> `OPERATION_IDENTITY_NOT_ALLOWED`). Consequently, direct Agent CLI writes are permitted only with an explicit `evaluation` Grant in the `sandbox` world: `sandbox`-only operations in `live` reject with `OPERATION_WORLD_NOT_ALLOWED` (locally at exit code `3`, or `403` at the server gateway), ungranted operations reject with `OPERATION_NOT_ALLOWED` (locally at exit code `3`, or `403` at the server gateway), `assist` Grants reject issuance or allowlisted writes with `OPERATION_IDENTITY_NOT_ALLOWED` (locally at exit code `3`, or `403` at the server gateway), and `evaluation` Grants are invalidated in `live` (`401 AGENT_TOKEN_INVALID`). The server gateway reads `workspace.world_mode` and enforces catalog requests in the matching four-step order: world (`OPERATION_WORLD_NOT_ALLOWED`) -> Grant allowlist (`OPERATION_NOT_ALLOWED`) -> identity / `sandbox` `evaluation` Grant (`OPERATION_IDENTITY_NOT_ALLOWED`) -> Practitioner Role (`ROLE_NOT_ALLOWED`).

```bash
clinmesh auth login --profile <profile> --server-url <url> --email <email> --password-stdin
clinmesh auth status --profile <profile>
clinmesh auth role use --profile <profile> --practitioner-role-id <role-id>
clinmesh context show
clinmesh workspace clock get
```

`workspace.events` is a staff-only browser NDJSON subscription, not an Agent query. Inspect its frame schema with `clinmesh operations schema workspace.events`. The browser supplies `X-ClinMesh-Practitioner-Role`, reconnects with `Last-Event-ID` and re-queries on a gap. Never use a transport cursor as an expected version or a receipt.

Use local discovery before an unfamiliar call. `operations schema` owns flags, nested input, expected versions, risk and output; Skills do not cache those fields.

```bash
clinmesh operations list
clinmesh operations schema reference.diagnoses.search
```

## Writes

- Read the current resource and draft versions first.
- Give each business intent one idempotency key and reuse that key only for an identical retry.
- Supply nested clinical input through `--input @<workspace-file>` or `--input -`.
- On `validation`, correct the named input before another call. On `MODULE_DISABLED` (HTTP `503`, exit code `3`, `type: 'authorization'`, `outcome: 'definitely_not_sent'`), stop immediately — the owning server module is disabled in the current runtime assembly, so do not request a new Grant, switch credentials, or poll `command receipt get`; report the unavailable module capability to the operator or inspect the active runtime assembly. On other `authentication` or `authorization` errors (`OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, `OPERATION_IDENTITY_NOT_ALLOWED`, `ROLE_NOT_ALLOWED`, `AGENT_TOKEN_INVALID`), stop and request a valid Grant or human context.
- On `conflict`, read current state and form a new intent; keep stale input as evidence but do not replay it.
- On `ambiguous_outcome`, query `command receipt get` with the original operation ID and idempotency key. A completed receipt is success; a missing or executing receipt is a stop condition for immediate resubmission.
- Preserve `error.correlationId` when present. It identifies the Server response and its runtime log; it is neither an idempotency key nor proof that a write completed.
- `hisOperationCatalog` (`risk: 'high-risk-write'`) is the sole `Clinical Risk Tier` source of truth. Human high-risk CLI commands require `--yes`; `mode: 'propose'` operations (`risk: 'write'`, `identities: ['agent', 'human']`, both `sandbox` and `live`) require `--idempotency-key` (never `--yes`) and are callable by allowlisted `assist` Agent Grants; direct Agent CLI writes (`mode: 'command'` / `mode: 'draft'`, except `encounter.clinical-document.sign.cancel`) require a server-bound `evaluation` Capability Grant in `sandbox` and do not add `--yes` (before sending business HTTP requests, the CLI locally pre-checks `worldMode`, Grant allowlist, and `purpose` from trusted context in fixed order and rejects at exit code `3` with `OPERATION_WORLD_NOT_ALLOWED`, `OPERATION_NOT_ALLOWED`, or `OPERATION_IDENTITY_NOT_ALLOWED`; `assist` Grants reject issuance/allowlisted writes with `OPERATION_IDENTITY_NOT_ALLOWED` and ungranted calls with `OPERATION_NOT_ALLOWED`; in `live`, `sandbox`-only operations reject with `OPERATION_WORLD_NOT_ALLOWED` and `evaluation` tokens fail with `401 AGENT_TOKEN_INVALID`); built-in Clinician Assistant calls park for 1-click clinician approval, and optional code execution (`codemode`) is disabled by default and restricted strictly to read-only `mode: 'query'` operations when enabled by an administrator (drafts, previews, proposals (`mode: 'propose'`), commands, and non-catalog write tools remain model-direct only).

```bash
clinmesh command receipt get --operation-id <operation-id> --idempotency-key <key>
```

## 第 ② 档操作提议与分级审批（`agent-action.*`）

除直接调用 `mode: 'query'` / `mode: 'preview'` / `mode: 'propose'` 操作外，外部智能体与内置助手可通过统一的提议队列对第 ② 档非临床事实写入（`mode: 'command'` 且 `risk: 'write'`，且在当前世界与委派岗位下允许，排除 `encounter.clinical-document.sign.cancel`、`clinical-changeset.*`、`agent-action.*`、`agent-write-approval.*` 与全部 `high-risk-write` 操作）提交待批准提议：

- **外部 Grant 双清单（`invoke` 与 `propose`）**：管理员签发外部 Agent Grant 时，通过 `--operation <id>` 授予直接调用白名单（`access_kind = 'invoke'`，受身份边界校验），通过 `--propose-operation <id>` 授予可提议的第 ② 档目标操作清单（`access_kind = 'propose'`，可列举仅限人类直接执行的第 ② 档命令，且网关仍拒绝外部智能体直接调用这些目标操作，返回 `403 OPERATION_NOT_ALLOWED`）。
- **`agent-action.propose`**（`mode: 'propose'`、`risk: 'write'`、`identities: ['agent']`、`idempotency: 'required'`、`expectedVersions: true`）：仅允许智能体调用；须按目标 `operationId` 提供对应 `input` 与最新 `expectedVersions`（输入校验失败的 `INVALID_INPUT` 错误会返回具体 `issue.path`）；目标不满足第 ② 档可提议规则或未列入外部 Grant `propose` 清单时返回 `403 OPERATION_NOT_PROPOSABLE`；提出时按当前管理员装配设置冻结审批模式（`per-item` / `batch` / `auto`）。
- **免审批（`auto`）模式与中断恢复**：`auto` 提议先落库并提交，随后内核开启新事务通过进程内不可伪造上下文以提出方身份直接执行目标命令，并通过 `beforeCommit` 钩子在目标同一事务内原子回写 `status = 'executed'`（若提交前主体关闭导致提议已过期，则回滚目标命令并返回 `409 PROPOSAL_NOT_PENDING`）；若进程在落库与执行间中断，服务端启动后由内核「免审批提议恢复」步骤按原执行幂等键查询目标回执（受理后异步类命令同时核对受理回执），存在回执则回填 `executed`，否则标记 `failed` 且绝不自动重跑。
- **`agent-action.list`**（`mode: 'query'`、`risk: 'read'`、`identities: ['agent', 'human']`）：智能体仅见自己提出的提议；人类按当前执业岗位与访问判定（含照护团队与非患者范围）过滤，支持 `--status`、`--operation-id`、`--subject-kind`、`--subject-id`、`--patient-id`、`--approval-mode`、`--non-patient-only`、`--limit`、`--offset`。
- **`agent-action.approve` / `agent-action.reject`**（`mode: 'command'`、`risk: 'write'`、`identities: ['human']`、`idempotency: 'required'`）：仅限目标操作允许岗位的人类调用，禁止自批（`403 PROPOSAL_SELF_APPROVAL_FORBIDDEN`）；`approve` 支持单条及多条批量批准（每条独立执行并返回逐条 `results[]`），但批量中包含 `per-item` 提议时整批拒绝并返回 `409 PROPOSAL_NOT_BATCH_APPROVABLE`；对非 `pending` 提议批准或拒绝返回 `409 PROPOSAL_NOT_PENDING`；门诊完诊或住院离院时自动将该主体下全部 `pending` 提议置为 `expired`。

```bash
clinmesh agent-action propose --input @action-proposal.json --idempotency-key <key>
clinmesh agent-action list --status pending --limit 50 --offset 0
clinmesh agent-action approve --input @action-approve.json --idempotency-key <key>
clinmesh agent-action reject --proposal-id 11111111-1111-4111-8111-111111111111 --idempotency-key <key>
clinmesh command receipt get --operation-id agent-action.propose --idempotency-key <key>
clinmesh command receipt get --operation-id agent-action.approve --idempotency-key <key>
clinmesh command receipt get --operation-id agent-action.reject --idempotency-key <key>
```

`action-proposal.json` 合成示例：

```json
{
  "operationId": "inbound.backfill.trigger",
  "input": {
    "portKey": "diagnostic-report-feed",
    "sourceSystem": "reference-hospital-lis",
    "fromSequence": 2,
    "toSequence": 4,
    "reason": "补拉序号缺口"
  },
  "expectedVersions": {},
  "rationale": "检测到检验回传序号 2-4 缺口，申请触发一次受控补拉"
}
```

`action-approve.json` 合成示例（单条批准或对多条 `batch` 模式提议批量批准）：

```json
{
  "proposalIds": [
    "11111111-1111-4111-8111-111111111111"
  ],
  "decisionNote": "已核对目标参数与业务理由，同意执行"
}
```

The CLI has no raw URL, method/body, SQL, FHIR write, Bundle write, or Case Truth command.
